// Receives the page's confirmed selection and calls Gemini.
// GEMINI_API_KEY is a Worker secret, never a value in this file.
// Do not deploy from this change. After a manual deploy, put the Worker
// URL in data/deep-read-endpoint.json. That URL is not a secret.
import { DeepReadError, generatePreview, redact } from "./deep_read.js";

const recent = new Map();

function originAllowed(origin) {
  if (!origin) return false;
  if (origin === "https://wenxuanguo-jpg.github.io") return true;
  try {
    const url = new URL(origin);
    return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  } catch {
    return false;
  }
}

function corsHeaders(origin) {
  const headers = {
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
  if (originAllowed(origin)) headers["access-control-allow-origin"] = origin;
  return headers;
}

function jsonResponse(origin, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...corsHeaders(origin) },
  });
}

function tooMany(ip) {
  const now = Date.now();
  const hits = (recent.get(ip) || []).filter((time) => now - time < 60 * 60 * 1000);
  if (hits.length >= 8) {
    recent.set(ip, hits);
    return true;
  }
  hits.push(now);
  recent.set(ip, hits);
  return false;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("origin") || "";
    if (request.method === "OPTIONS") {
      return new Response(null, { status: originAllowed(origin) ? 204 : 403, headers: corsHeaders(origin) });
    }
    if (request.method !== "POST" || new URL(request.url).pathname !== "/deep-read") {
      return jsonResponse(origin, 404, { error: "没有这个接口。" });
    }
    if (!originAllowed(origin)) return jsonResponse(origin, 403, { error: "这个页面不能调用生成接口。" });
    const ip = request.headers.get("cf-connecting-ip") || "local";
    if (tooMany(ip)) return jsonResponse(origin, 429, { error: "生成太频繁。已发布精读没有改变。" });
    let payload;
    try {
      const text = await request.text();
      if (text.length > 200_000) throw new DeepReadError("勾选内容太长。");
      payload = JSON.parse(text);
    } catch (error) {
      const message = error instanceof DeepReadError ? error.message : "勾选内容不是 JSON。";
      return jsonResponse(origin, 400, { error: message });
    }
    try {
      const preview = await generatePreview(payload, {
        apiKey: env.GEMINI_API_KEY || "",
        model: env.GEMINI_MODEL || "",
      });
      return jsonResponse(origin, 200, preview);
    } catch (error) {
      const secret = env.GEMINI_API_KEY || "";
      const message = error instanceof DeepReadError ? redact(error.message, secret) : "生成没有完成。已发布精读没有改变。";
      const status = message.includes("GEMINI_API_KEY") ? 500 : 400;
      return jsonResponse(origin, status, { error: message });
    }
  },
};
