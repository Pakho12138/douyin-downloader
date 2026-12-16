// Shared trust boundary for every URL the server fetches or signs.
//
// Parser responses are untrusted input: a compromised or buggy upstream
// must not be able to turn this site into a relay for arbitrary hosts.
// The same validation therefore runs when a URL is accepted from an
// upstream, before a relay path is signed, and again in the media
// endpoints immediately before fetching. A signature proves provenance;
// it does not replace the host check.

export type MediaKind = "image" | "video";

const IMAGE_HOST_SUFFIXES = [
  "douyinpic.com",
  "douyin.com",
  "iesdouyin.com",
  "amemv.com",
  "byteimg.com",
  "ibyteimg.com",
  "pstatp.com",
  "toutiaoimg.com",
  "bytecdn.cn",
  "ibytedtos.com",
  "bytetos.com",
];

const VIDEO_HOST_SUFFIXES = [
  "douyinvod.com",
  "douyin.com",
  "iesdouyin.com",
  "amemv.com",
  "snssdk.com",
  "douyinstatic.com",
  "byteimg.com",
  "ibyteimg.com",
  "pstatp.com",
  "toutiaoimg.com",
  "bytecdn.cn",
  "ibytedtos.com",
  "bytetos.com",
  // Live-photo clips have been observed on these ByteDance CDN
  // families. Add a registrable suffix only after observing a real
  // parser result on it; never loosen this to arbitrary hosts.
  "usergrowth.com.cn",
  "zjcdn.com",
];

const DOUYIN_PAGE_HOST_SUFFIXES = ["douyin.com", "iesdouyin.com", "amemv.com"];

function hostMatchesSuffix(hostname: string, suffixes: string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return suffixes.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}

function parseHttpUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 4096) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === "https:") {
    if (url.port && url.port !== "443") return null;
  } else if (url.protocol === "http:") {
    if (url.port && url.port !== "80") return null;
  } else {
    return null;
  }
  return url;
}

/**
 * Validate a media URL returned by an upstream parser. Media is only
 * fetched over HTTPS from known Douyin/ByteDance CDN suffixes.
 */
export function validateMediaUrl(
  raw: unknown,
  kind: MediaKind,
): string | null {
  const url = parseHttpUrl(raw);
  if (!url) return null;
  const suffixes = kind === "image" ? IMAGE_HOST_SUFFIXES : VIDEO_HOST_SUFFIXES;
  if (!hostMatchesSuffix(url.hostname, suffixes)) return null;
  // Some parser results still carry http:// CDN URLs. Upgrade the
  // allowlisted host to HTTPS instead of fetching cleartext or
  // rejecting an otherwise legitimate result.
  url.protocol = "https:";
  url.port = "";
  url.hash = "";
  return url.toString();
}

export function isAllowedMediaUrl(raw: unknown, kind: MediaKind): boolean {
  return validateMediaUrl(raw, kind) !== null;
}

/** Validate a user-supplied Douyin page/share URL by parsed hostname. */
export function validateDouyinPageUrl(raw: unknown): string | null {
  const url = parseHttpUrl(raw);
  if (!url) return null;
  if (!hostMatchesSuffix(url.hostname, DOUYIN_PAGE_HOST_SUFFIXES)) return null;
  url.hash = "";
  return url.toString();
}

export function isDouyinPageUrl(raw: unknown): boolean {
  return validateDouyinPageUrl(raw) !== null;
}

export function isDouyinShortLink(raw: unknown): boolean {
  const url = parseHttpUrl(raw);
  return url?.hostname.toLowerCase() === "v.douyin.com";
}

export interface ValidatedFetchOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  maxRedirects?: number;
}

/**
 * Fetch while validating every redirect hop. `redirect: "follow"` would
 * let an allowlisted first hop bounce the server to an arbitrary host.
 */
export async function fetchWithValidatedRedirects(
  initialUrl: string,
  validate: (url: string) => string | null,
  options: ValidatedFetchOptions = {},
): Promise<Response> {
  let current = validate(initialUrl);
  if (!current) throw new Error("url not allowed");
  const maxRedirects = options.maxRedirects ?? 5;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetch(current, {
      headers: options.headers,
      redirect: "manual",
      signal: options.signal,
    });
    if (res.status < 300 || res.status >= 400) return res;
    const location = res.headers.get("location");
    await res.body?.cancel().catch(() => undefined);
    if (!location || hop === maxRedirects) {
      throw new Error("too many redirects");
    }
    const next = validate(new URL(location, current).toString());
    if (!next) throw new Error("redirect target not allowed");
    current = next;
  }
  throw new Error("too many redirects");
}

export function fetchMediaUrl(
  url: string,
  kind: MediaKind,
  options: ValidatedFetchOptions = {},
): Promise<Response> {
  return fetchWithValidatedRedirects(
    url,
    (candidate) => validateMediaUrl(candidate, kind),
    options,
  );
}
