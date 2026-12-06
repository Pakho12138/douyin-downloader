// Signed media-relay URLs (general fix, 2026-12-06).
//
// Problem this replaces: /api/video used to decide access purely by a
// host allowlist. The parsers return media URLs on whatever ByteDance
// CDN family happens to serve that file — douyinvod for the main
// video, douyinstatic for music, and for live-photo clips a DIFFERENT
// family per clip within one post (usergrowth, then zjcdn, both
// observed live). Every unlisted family broke that clip's preview
// and download with a misleading "link expired" error, and the
// allowlist had to be patched host by host forever.
//
// Fix: trust provenance, not the host. When /api/parse builds a
// record, it attaches to every media URL a pre-signed relay path
// (/api/video?url=…&exp=…&sig=…). The relay verifies the HMAC: a
// valid signature proves the URL was issued by our own parser, so
// ANY host it returns works — no enumeration. Unsigned requests
// still fall back to the legacy host allowlist (older cached
// clients), and a forged/absent signature for an unlisted host is
// refused, so the endpoint is still not an open proxy (the P0 cost
// controls — rate limit + this gate — stay intact).
//
// Secret source, in order: the MEDIA_SIGN_SECRET Pages env var; else
// a random secret generated once and kept in the RATE_LIMIT_KV
// namespace (server-side only, never shipped to clients or the
// repo). If neither is available, signing is disabled and the relay
// behaves exactly as the old allowlist-only version.

import type { RateLimitEnv, RateLimitKv } from "./ratelimit";

export interface SignEnv extends RateLimitEnv {
  MEDIA_SIGN_SECRET?: string;
}

const KV_SECRET_KEY = "media-sign:secret:v1";
/** Signed relay paths stay valid this long after a parse. The CDN
 *  URLs they wrap expire on their own schedule anyway, and every
 *  refresh/re-parse mints fresh ones. */
export const SIGN_TTL_SEC = 6 * 60 * 60;

let cachedSecret: string | null = null;

function randomSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function getSignSecret(env?: SignEnv): Promise<string | null> {
  if (cachedSecret) return cachedSecret;
  if (env?.MEDIA_SIGN_SECRET) {
    cachedSecret = env.MEDIA_SIGN_SECRET;
    return cachedSecret;
  }
  const kv: RateLimitKv | undefined = env?.RATE_LIMIT_KV;
  if (kv) {
    try {
      const existing = await kv.get(KV_SECRET_KEY);
      if (existing) {
        cachedSecret = existing;
        return cachedSecret;
      }
      const fresh = randomSecret();
      await kv.put(KV_SECRET_KEY, fresh);
      cachedSecret = fresh;
      return cachedSecret;
    } catch {
      return null;
    }
  }
  return null;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Builds the signed /api/video path for one raw media URL, or null
 *  when signing is unavailable (caller then leaves the raw URL and
 *  the client falls back to building an unsigned relay path). */
export async function signedVideoPath(
  env: SignEnv | undefined,
  rawUrl: string | null,
): Promise<string | null> {
  if (!rawUrl) return null;
  const secret = await getSignSecret(env);
  if (!secret) return null;
  const exp = Math.floor(Date.now() / 1000) + SIGN_TTL_SEC;
  const sig = await hmacHex(secret, `${rawUrl}.${exp}`);
  return `/api/video?url=${encodeURIComponent(rawUrl)}&exp=${exp}&sig=${sig}`;
}

/** Verifies a relay request's signature against its url/exp params. */
export async function verifyVideoSignature(
  env: SignEnv | undefined,
  rawUrl: string,
  expRaw: string | null,
  sig: string | null,
): Promise<boolean> {
  if (!expRaw || !sig) return false;
  const exp = Number.parseInt(expRaw, 10);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const secret = await getSignSecret(env);
  if (!secret) return false;
  const expected = await hmacHex(secret, `${rawUrl}.${exp}`);
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  }
  return diff === 0;
}
