// POST /api/parse { text } → { record }
// Runs the Douyin parse pipeline (functions/_lib/parse.ts) and returns a
// RecordView. The record is NOT stored server-side — the client saves it
// into localStorage history and assigns its local id (server id is 0).

import {
  extractDouyinUrl,
  isDouyinUrl,
  parsePost,
  toRecordView,
} from "../_lib/parse";

interface PagesContext {
  request: Request;
}

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  let body: unknown;
  try {
    body = await context.request.json();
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
    return jsonError("没有识别到链接，请粘贴抖音的分享链接或整段分享文案", 400);
  }
  if (!isDouyinUrl(url)) {
    return jsonError("这看起来不是抖音链接，请粘贴抖音分享链接", 400);
  }

  try {
    const parsed = await parsePost(url);
    return Response.json({ record: toRecordView(parsed, url) });
  } catch (error) {
    return jsonError(
      error instanceof Error ? error.message : "解析失败，请稍后重试",
      422,
    );
  }
}

export function onRequest(): Response {
  return jsonError("Method Not Allowed", 405);
}
