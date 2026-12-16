// POST /api/parse { text } → { record }
// Runs the Douyin parse pipeline (functions/_lib/parse.ts) and returns a
// RecordView. The record is NOT stored server-side — the client saves it
// into localStorage history and assigns its local id (server id is 0).

import { extractDouyinUrl, parsePost, toRecordView } from "../_lib/parse";
import {
  checkDailyBudget,
  checkRateLimit,
  rateLimitJsonResponse,
  releaseParseSlot,
  tryAcquireParseSlot,
} from "../_lib/ratelimit";
import type { SignEnv } from "../_lib/sign";

interface PagesContext {
  request: Request;
  env?: SignEnv;
}

/** Per-IP parse budget: far above one person's real usage, far below
 *  what upstream-flooding abuse needs. */
const RATE_LIMIT_PER_MINUTE = 30;
/** Site-wide upstream parse attempts per Beijing day. */
const DAILY_PARSE_BUDGET = 3000;
/** Request bodies are capped before JSON parsing. */
const MAX_BODY_BYTES = 32 * 1024;

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

async function readJsonBody(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    await request.body?.cancel().catch(() => undefined);
    throw new Error("body too large");
  }
  if (!request.body) throw new Error("empty body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("body too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

const SAFE_PARSE_ERRORS = new Set([
  "这看起来不是抖音链接，请粘贴抖音分享链接",
  "解析服务暂时连不上，请稍后重试",
  "解析失败，请换个链接重试",
  "解析结果不完整，请稍后重试",
  "没有拿到可下载的内容，作品可能已被删除或设为私密",
  "这个分享链接已失效或不完整，请回抖音重新复制一次链接再试",
  "解析失败，请稍后重试；如果作品已被删除或设为私密，也会解析失败",
]);

function safeParseError(error: unknown): string {
  return error instanceof Error && SAFE_PARSE_ERRORS.has(error.message)
    ? error.message
    : "解析失败，请稍后重试";
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  // Rate-limit first, before reading or parsing the body: invalid and
  // oversized requests must count against the same budget as valid ones.
  // Parse fails closed if the shared counter layer is unavailable.
  const limit = await checkRateLimit(
    context.env,
    "parse",
    context.request,
    RATE_LIMIT_PER_MINUTE,
    { failureMode: "closed" },
  );
  if (!limit.allowed) {
    return rateLimitJsonResponse(
      limit,
      limit.tier === "unavailable"
        ? "解析服务暂时不可用，请稍后重试"
        : undefined,
    );
  }

  let body: unknown;
  try {
    body = await readJsonBody(context.request);
  } catch {
    return jsonError("请求格式不对，请重试", 400);
  }
  const text =
    body && typeof body === "object" && "text" in body
      ? (body as { text?: unknown }).text
      : undefined;
  if (typeof text !== "string" || text.trim().length === 0 || text.length > 4000) {
    return jsonError("先粘贴抖音分享链接或整段分享文案", 400);
  }

  const url = extractDouyinUrl(text);
  if (!url) {
    return jsonError("没有识别到抖音链接，请粘贴抖音的分享链接或整段分享文案", 400);
  }

  if (!tryAcquireParseSlot()) {
    return jsonError("解析的人有点多，请稍等一下再试", 429);
  }

  try {
    const budget = await checkDailyBudget(
      context.env,
      "parse",
      DAILY_PARSE_BUDGET,
    );
    if (!budget.allowed) {
      return rateLimitJsonResponse(
        budget,
        budget.tier === "unavailable"
          ? "解析服务暂时不可用，请稍后重试"
          : "今天解析次数已达上限，请明天再试",
      );
    }
    const parsed = await parsePost(url);
    return Response.json({ record: await toRecordView(parsed, url, context.env) });
  } catch (error) {
    return jsonError(safeParseError(error), 422);
  } finally {
    releaseParseSlot();
  }
}

export function onRequest(): Response {
  return jsonError("Method Not Allowed", 405);
}
