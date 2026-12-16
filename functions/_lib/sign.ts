// Signed media-relay URLs.
//
// A signature proves a URL was issued by our parser and has not been
// altered or expired. It is NOT a substitute for host validation:
// parser output is untrusted, so URLs are checked against known
// Douyin/ByteDance CDN suffixes before signing and again in
// /api/video before fetching. This keeps a compromised upstream from
// using the signer to launder an arbitrary host into the relay.
//
// Secret source, in order: the MEDIA_SIGN_SECRET Pages env var; else
// a random secret generated once and kept in the RATE_LIMIT_KV
// namespace (server-side only, never shipped to clients or the repo).
//
// KV consistency rules (learned live, 2026-12-06): KV is eventually
// consistent, so during first-ever generation two isolates can each
// mint a DIFFERENT secret and cache it — signatures from one then
// fail verification on the other, seemingly at random per clip. The
// protocol below therefore treats the KV-stored value as the only
// truth: a self-generated candidate is never cached until it has
// been read back from KV, and a failed verification forces one
// fresh KV re-read and retries with whatever is stored now, healing
// any isolate that cached a race loser. Once generation settles,
// every isolate converges on the single stored secret.

import { validateMediaUrl } from "./media-url";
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

async function readStoredSecret(kv: RateLimitKv): Promise<string | null> {
  try {
    return await kv.get(KV_SECRET_KEY);
  } catch {
    return null;
  }
}

/**
 * Resolves the signing secret. With `fresh: true`, any cached value
 * is bypassed and the KV-stored value (the source of truth) is
 * re-read and re-cached. Returns null only when no secret source is
 * available at all (signing disabled; the relay then behaves as the
 * old allowlist-only version).
 */
export async function getSignSecret(
  env?: SignEnv,
  opts?: { fresh?: boolean },
): Promise<string | null> {
  if (env?.MEDIA_SIGN_SECRET) return env.MEDIA_SIGN_SECRET;
  const kv: RateLimitKv | undefined = env?.RATE_LIMIT_KV;
  if (!kv) return null;
  if (cachedSecret && !opts?.fresh) return cachedSecret;

  const stored = await readStoredSecret(kv);
  if (stored) {
    cachedSecret = stored;
    return stored;
  }
  if (opts?.fresh) {
    // Fresh re-read found nothing readable right now (KV lag or a
    // transient read error): keep whatever we already hold rather
    // than dropping a possibly-good secret or minting a rival one.
    return cachedSecret;
  }
  if (cachedSecret) return cachedSecret;

  // First-ever generation (nothing cached, nothing stored): mint a
  // candidate, store it, then READ IT BACK and cache only what KV
  // actually holds — another isolate may have won the race, and its
  // value is the truth, not ours.
  const candidate = randomSecret();
  try {
    await kv.put(KV_SECRET_KEY, candidate);
  } catch {
    return candidate;
  }
  const landed = await readStoredSecret(kv);
  if (landed) {
    cachedSecret = landed;
    return landed;
  }
  // KV read-after-write lag: use the candidate for this request
  // only, WITHOUT caching — the next request re-reads KV and
  // converges on the stored value.
  return candidate;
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

function sigMatches(expected: string, given: string): boolean {
  if (expected.length !== given.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  }
  return diff === 0;
}

/** Builds the signed /api/video path for one raw media URL, or null
 *  when signing is unavailable (caller then leaves the raw URL and
 *  the client falls back to building an unsigned relay path). */
export async function signedVideoPath(
  env: SignEnv | undefined,
  rawUrl: string | null,
): Promise<string | null> {
  const validatedUrl = validateMediaUrl(rawUrl, "video");
  if (!validatedUrl) return null;
  // KV-backed secrets are re-read fresh when signing: an isolate
  // still caching a first-generation race loser must not keep
  // minting signatures the rest of the fleet will reject. (Env-var
  // secrets are fleet-wide by construction and skip the re-read.)
  let secret = await getSignSecret(
    env,
    env?.MEDIA_SIGN_SECRET ? undefined : { fresh: true },
  );
  if (!secret) {
    // Nothing stored yet (brand-new deployment): fall through to
    // the generation protocol on the non-fresh path.
    secret = await getSignSecret(env);
  }
  if (!secret) return null;
  const exp = Math.floor(Date.now() / 1000) + SIGN_TTL_SEC;
  const sig = await hmacHex(secret, `${validatedUrl}.${exp}`);
  return `/api/video?url=${encodeURIComponent(validatedUrl)}&exp=${exp}&sig=${sig}`;
}

/** Verifies a relay request's signature against its url/exp params.
 *  On a first failure, forces one fresh KV re-read of the secret and
 *  retries — this is what heals an isolate that cached a losing
 *  secret from the first-generation race (see header). */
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
  const message = `${rawUrl}.${exp}`;
  const secret = await getSignSecret(env);
  if (secret && sigMatches(await hmacHex(secret, message), sig)) {
    return true;
  }
  if (!env?.MEDIA_SIGN_SECRET && env?.RATE_LIMIT_KV) {
    const fresh = await getSignSecret(env, { fresh: true });
    if (fresh && fresh !== secret) {
      return sigMatches(await hmacHex(fresh, message), sig);
    }
  }
  return false;
}
