export const READING_PROMPT = "请对以下新闻逐篇阅读原文全文，核对数据和口径，再分析其对家庭光伏与储能的影响、适用边界及待核实问题。不要只复述候选摘要。";

export const SYSTEM_PROMPT = `你在填写已经上线的「本周精读」卡片。不要改版式和字段，只填文字。
${READING_PROMPT}
只根据给出的原文摘录和候选摘要写，用中文，用自己的话压缩。不要大段摘抄原文。
不要编造摘录里没有的数字、日期、功率、容量、价格、比例或上市时间。金额保留原文货币，不要换算。
balcony_relevance 只能是「高」「中」「低」：
高＝直接讲阳台光伏、插电式光储或阳台储能；
中＝家庭储能、户用光伏、动态电价、并网或安装规则，和阳台场景间接相关；
低＝几乎不涉及阳台或家庭储能。
conclusion 一句，写对家庭光伏与储能的影响。
balcony_link 一句，写和阳台储能的关系；关系弱就直接说弱在哪里。
facts 最多 3 条，每条一句，只写摘录里核对过的事实。
note 写适用边界和待核实问题；没有就用空字符串。原文没抓到时，note 必须以「原文未能抓取，以下仅依据候选摘要。」开头。
按输入顺序返回，url 原样带回，不要调换篇目。`;

export const DEEP_READ_KEYS = [
  "id",
  "title",
  "original_title",
  "source",
  "published",
  "region",
  "category",
  "url",
  "balcony_relevance",
  "conclusion",
  "balcony_link",
  "facts",
  "note",
];

const MAX_ITEMS = 15;
const MAX_ARTICLE_CHARS = 8000;
const DEFAULT_MODEL = "gemini-2.5-flash";
const BLOCKED_HOSTS = new Set(["localhost", "metadata.google.internal", "metadata.google"]);

export class DeepReadError extends Error {}

export function cleanText(value, limit) {
  if (typeof value !== "string") return "";
  const text = value
    .replace(/<[^>]*>/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > limit ? text.slice(0, limit).trim() : text;
}

export function safeHttpUrl(value) {
  if (typeof value !== "string") return "";
  const raw = value.trim();
  if (!raw || raw.length > 2000) return "";
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  if (parsed.username || parsed.password) return "";
  parsed.hash = "";
  return parsed.href;
}

function privateIp(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return host.includes(":") && (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80"));
  const parts = match.slice(1).map(Number);
  if (parts.some((part) => part > 255)) return true;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
}

export function publicUrlProblem(value) {
  const href = safeHttpUrl(value);
  if (!href) return "链接不是公开网页";
  const host = new URL(href).hostname.toLowerCase().replace(/\.$/, "");
  if (BLOCKED_HOSTS.has(host) || host.endsWith(".local") || host.endsWith(".internal") || privateIp(host)) {
    return "链接不是公开网页";
  }
  return "";
}

export function extractText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseRequest(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new DeepReadError("没有收到勾选内容。");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.report_date || "")) {
    throw new DeepReadError("周报日期需要是 YYYY-MM-DD。");
  }
  const selected = payload.selected_for_deep_reading;
  if (!Array.isArray(selected) || selected.length === 0) throw new DeepReadError("没有勾选任何新闻。");
  if (selected.length > MAX_ITEMS) throw new DeepReadError(`一次最多 ${MAX_ITEMS} 篇。`);
  const items = [];
  const seen = new Set();
  for (const raw of selected) {
    if (!raw || typeof raw !== "object") throw new DeepReadError("有一条勾选不是对象。");
    if (typeof raw.id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(raw.id)) {
      throw new DeepReadError("有一条新闻缺少有效 id。");
    }
    const url = safeHttpUrl(raw.url || "");
    const problem = publicUrlProblem(url);
    if (!url || problem) throw new DeepReadError(`${raw.id} 的原文链接不是公开网页。`);
    const title = cleanText(raw.title, 500);
    if (!title) throw new DeepReadError(`${raw.id} 缺少标题。`);
    const key = url.replace(/\/$/, "").toLowerCase();
    if (seen.has(raw.id) || seen.has(key)) continue;
    seen.add(raw.id);
    seen.add(key);
    items.push({
      id: raw.id,
      title,
      source: cleanText(raw.source, 120),
      published: cleanText(raw.published, 80),
      category: cleanText(raw.category, 40),
      region: cleanText(raw.region, 40),
      summary: cleanText(raw.summary, 2000),
      meaning: cleanText(raw.meaning, 500),
      url,
      normUrl: key,
    });
  }
  if (!items.length) throw new DeepReadError("没有可用的勾选新闻。");
  return { report_date: payload.report_date, items };
}

export function buildPrompt(request, fetches) {
  const blocks = request.items.map((item, index) => {
    const fetched = fetches[index] || {};
    const body = fetched.ok && fetched.text
      ? fetched.text
      : `（原文未能抓取：${fetched.error || "未知原因"}）`;
    return [
      `<<<ARTICLE ${item.id}>>>`,
      fetched.ok ? "状态：原文摘录" : "状态：原文未抓到",
      `url: ${item.url}`,
      `标题: ${item.title}`,
      `来源: ${item.source}`,
      `日期: ${item.published}`,
      `分类: ${item.category}`,
      `地区: ${item.region}`,
      `候选摘要: ${item.summary}`,
      `看点: ${item.meaning}`,
      body,
      "<<<END ARTICLE>>>",
    ].join("\n");
  });
  return `${READING_PROMPT}\n\n周报日期：${request.report_date}\n\n${blocks.join("\n\n")}`;
}

export function normalize(modelItems, request, fetches) {
  const byUrl = new Map();
  for (const raw of modelItems || []) {
    if (!raw || typeof raw !== "object") continue;
    const key = safeHttpUrl(String(raw.url || "")).replace(/\/$/, "").toLowerCase();
    if (key && !byUrl.has(key)) byUrl.set(key, raw);
  }
  const missing = request.items.filter((item) => !byUrl.has(item.normUrl)).map((item) => item.title);
  if (missing.length) throw new DeepReadError(`模型没有按原文链接返回全部篇目：${missing.slice(0, 5).join("、")}`);
  return request.items.map((item, index) => {
    const raw = byUrl.get(item.normUrl);
    const fetched = fetches[index] || {};
    let note = cleanText(raw.note, 220);
    if (!fetched.ok && !note.includes("原文未能抓取")) {
      note = (`原文未能抓取，以下仅依据候选摘要。${note}`).slice(0, 220);
    }
    const relevance = ["高", "中", "低"].includes(raw.balcony_relevance) ? raw.balcony_relevance : "中";
    const facts = [];
    if (Array.isArray(raw.facts)) {
      for (const fact of raw.facts) {
        const cleaned = cleanText(fact, 180);
        if (cleaned) facts.push(cleaned);
        if (facts.length === 3) break;
      }
    }
    const read = {
      id: `deep-${item.id}`,
      title: cleanText(raw.title, 80) || item.title.slice(0, 80),
      original_title: item.title.slice(0, 500),
      source: item.source,
      published: item.published,
      region: item.region,
      category: item.category,
      url: item.url,
      balcony_relevance: relevance,
      conclusion: cleanText(raw.conclusion, 220),
      balcony_link: cleanText(raw.balcony_link, 220),
      facts,
      note,
    };
    const keys = Object.keys(read);
    if (keys.length !== DEEP_READ_KEYS.length || keys.some((key, i) => key !== DEEP_READ_KEYS[i])) {
      throw new DeepReadError("精读字段和页面不一致。");
    }
    return read;
  });
}

export function validateModelName(model) {
  const name = (model || "").trim() || DEFAULT_MODEL;
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(name)) throw new DeepReadError("GEMINI_MODEL 不是合法的模型名。");
  return name;
}

export function redact(text, secret) {
  let cleaned = text || "";
  if (secret) cleaned = cleaned.split(secret).join("[redacted]");
  return cleaned.replace(/AIza[0-9A-Za-z_-]{10,}/g, "[redacted]").slice(0, 500);
}

export async function callGemini(prompt, model, apiKey, fetchImpl = fetch) {
  const secret = apiKey || "";
  if (!secret.trim()) {
    throw new DeepReadError("GEMINI_API_KEY 还没有配在 Cloudflare Worker 的密钥里。不要把密钥写进页面或仓库。");
  }
  const modelName = validateModelName(model);
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`;
  if (endpoint.includes(secret)) throw new DeepReadError("拒绝把密钥放进请求地址。");
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": secret },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 8192,
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              items: {
                type: "ARRAY",
                items: {
                  type: "OBJECT",
                  properties: {
                    url: { type: "STRING" },
                    title: { type: "STRING" },
                    balcony_relevance: { type: "STRING", enum: ["高", "中", "低"] },
                    conclusion: { type: "STRING" },
                    balcony_link: { type: "STRING" },
                    facts: { type: "ARRAY", items: { type: "STRING" } },
                    note: { type: "STRING" },
                  },
                  required: ["url", "title", "balcony_relevance", "conclusion", "balcony_link", "facts", "note"],
                },
              },
            },
            required: ["items"],
          },
        },
      }),
    });
  } catch {
    throw new DeepReadError("Gemini 请求没有完成。没有写入已发布精读。");
  }
  if (!response.ok) {
    const detail = await response.text();
    throw new DeepReadError(redact(`Gemini 请求失败：HTTP ${response.status} ${detail}`, secret));
  }
  let data;
  try {
    data = await response.json();
    const text = data.candidates[0].content.parts[0].text;
    const parsed = JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
    const items = Array.isArray(parsed) ? parsed : parsed.items;
    if (!Array.isArray(items)) throw new Error("missing items");
    return items;
  } catch (error) {
    if (error instanceof DeepReadError) throw error;
    throw new DeepReadError("Gemini 没有返回可解析的正文。没有写入已发布精读。");
  }
}

export async function fetchArticle(url, fetchImpl = fetch) {
  const problem = publicUrlProblem(url);
  if (problem) return { url, ok: false, status: 0, error: problem, text: "" };
  let current = url;
  for (let hop = 0; hop < 4; hop += 1) {
    if (publicUrlProblem(current)) return { url, ok: false, status: 0, error: "重定向离开了公开网页", text: "" };
    let response;
    try {
      response = await fetchImpl(current, {
        method: "GET",
        redirect: "manual",
        headers: { accept: "text/html, text/plain;q=0.9", "user-agent": "BalconyEnergyDeepRead/1.0" },
        signal: AbortSignal.timeout(12000),
      });
    } catch {
      return { url, ok: false, status: 0, error: "抓取失败", text: "" };
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return { url, ok: false, status: response.status, error: `HTTP ${response.status}`, text: "" };
      current = new URL(location, current).href;
      continue;
    }
    if (!response.ok) return { url, ok: false, status: response.status, error: `HTTP ${response.status}`, text: "" };
    const ctype = response.headers.get("content-type") || "";
    const kind = ctype.split(";")[0].trim().toLowerCase();
    if (kind && !["text/html", "text/plain", "application/xhtml+xml", "application/xml", "text/xml"].includes(kind)) {
      return { url, ok: false, status: response.status, error: "不是网页正文", text: "" };
    }
    const html = (await response.text()).slice(0, 1_000_000);
    const text = extractText(html).slice(0, MAX_ARTICLE_CHARS);
    if (text.length < 40) return { url, ok: false, status: response.status, error: "正文太短", text: "" };
    return { url, ok: true, status: response.status, error: "", text };
  }
  return { url, ok: false, status: 0, error: "重定向次数过多", text: "" };
}

async function fetchAll(items, fetchImpl) {
  const fetches = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      fetches[index] = await fetchArticle(items[index].url, fetchImpl);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
  return fetches;
}

export async function generatePreview(payload, options = {}) {
  const request = parseRequest(payload);
  const fetchImpl = options.fetchImpl || fetch;
  const fetches = options.skipFetch
    ? request.items.map((item) => ({ url: item.url, ok: false, status: 0, error: "未抓取", text: "" }))
    : await fetchAll(request.items, fetchImpl);
  const model = validateModelName(options.model);
  const modelItems = options.complete
    ? await options.complete(request, fetches)
    : await callGemini(buildPrompt(request, fetches), model, options.apiKey, fetchImpl);
  const deepReads = normalize(modelItems, request, fetches);
  return {
    status: "preview",
    report_date: request.report_date,
    model,
    deep_reads: deepReads,
  };
}
