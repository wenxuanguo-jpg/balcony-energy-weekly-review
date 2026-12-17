const STORAGE_KEY_PREFIX = "balcony-energy-weekly-review-v1:";
const REPO = "wenxuanguo-jpg/balcony-energy-weekly-review";
const MAX_DEEP_READ_SELECTION = 15;
const PREVIEW_KEY = "balcony-energy-weekly-review-preview:";
const READING_PROMPT = "请对以下新闻逐篇阅读原文全文，核对数据和口径，再分析其对家庭光伏与储能的影响、适用边界及待核实问题。不要只复述候选摘要。";
const $ = (s) => document.querySelector(s);
const list = $("#article-list");
const status = $("#status");
const count = $("#selection-count");
const confirmButton = $("#confirm-selection");
const downloadButton = $("#download-selection");
const clearButton = $("#clear-selection");
const deepList = $("#deep-list");
const weekSelect = $("#week-select");

let articles = [];
let selectedIds = new Set();
let confirmedIds = [];
let deepReads = [];      // 精读（凝练版优先，缺失时退回原精读文件）
let condensed = null;    // 凝练数据
let activeWeek = "current";
let reportDate = "";
let filter = "all";
let currentWeekData = null;
let generating = false;
let previewActive = false;
const restoreButton = $("#restore-published");

const unavailableWeeks = [
  { report_date: "2026-12-01", week_start: "2026-12-01", week_end: "2026-12-07", unavailable: true },
];

function loadSelection(week = activeWeek) {
  try {
    const stored = localStorage.getItem(STORAGE_KEY_PREFIX + week);
    const value = JSON.parse(stored ?? localStorage.getItem("balcony-energy-weekly-review-v1") ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((id) => typeof id === "string") : []);
  } catch { return new Set(); }
}
function saveSelection() { try { localStorage.setItem(STORAGE_KEY_PREFIX + activeWeek, JSON.stringify([...selectedIds])); } catch {} }
function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}
function safeUrl(value) {
  try { const u = new URL(value); return ["http:", "https:"].includes(u.protocol) ? u.href : ""; } catch { return ""; }
}
function normUrl(value) { return safeUrl(value).replace(/\/$/, "").toLowerCase(); }
function shortDate(value) {
  if (!value) return "";
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(5, 10);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 10);
  return String(d.getUTCMonth() + 1).padStart(2, "0") + "-" + String(d.getUTCDate()).padStart(2, "0");
}
function setStatus(text, cls = "status") {
  status.hidden = !text;
  status.textContent = text || "";
  status.className = cls;
}

// 候选 ↔ 精读：按原文链接对应
function deepForCandidate(article) {
  const u = normUrl(article.url);
  return deepReads.find((d) => normUrl(d.url) === u) || null;
}
function candidateForDeep(deep) {
  const u = normUrl(deep.url);
  return articles.find((a) => normUrl(a.url) === u) || null;
}
function deepIndex(deep) { return deepReads.indexOf(deep) + 1; }
const relClass = (r) => (r === "高" ? "high" : r === "中" ? "mid" : "low");

function renderDeepCard(item, index) {
  const rel = item.balcony_relevance || "";
  const card = node("article", "deep-card" + (rel === "中" ? " rel-mid-card" : rel === "低" ? " rel-low-card" : ""));
  card.id = "deep-" + (index + 1);
  const top = node("div", "deep-top");
  top.append(node("span", "deep-no", String(index + 1).padStart(2, "0")));
  if (rel) {
    const badge = node("span", "rel rel-" + relClass(rel), rel);
    badge.title = "与阳台储能的关联：" + rel;
    top.append(badge);
  }
  top.append(node("span", "", [item.region, item.category].filter(Boolean).join(" · ")));
  top.append(node("span", "spacer"));
  const cand = candidateForDeep(item);
  if (cand) {
    const n = articles.indexOf(cand) + 1;
    const link = node("a", "origin from-cand", "候选 #" + String(n).padStart(2, "0"));
    link.href = "#cand-" + cand.id;
    link.title = "来自本期候选第 " + n + " 条";
    top.append(link);
  } else {
    top.append(node("span", "origin", "不在本期候选"));
  }
  card.append(top, node("h3", "", item.title || "未命名"));

  if (item.condensed) {
    card.append(node("p", "conclusion", item.conclusion));
    if (item.balcony_link) {
      const b = node("p", "balcony");
      b.append(node("b", "", "阳台储能"), document.createTextNode(item.balcony_link));
      card.append(b);
    }
    if (Array.isArray(item.facts) && item.facts.length) {
      const ul = node("ul", "facts");
      for (const f of item.facts.slice(0, 3)) ul.append(node("li", "", f));
      card.append(ul);
    }
    if (item.note) card.append(node("p", "note", item.note));
  } else if (item.claim) {
    card.append(node("p", "conclusion", item.claim));
  }

  const foot = node("div", "deep-foot");
  foot.append(node("span", "", [item.source, shortDate(item.published)].filter(Boolean).join(" · ")));
  const url = safeUrl(item.url);
  if (url) {
    const a = node("a", "", "原文 ↗");
    a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer";
    foot.append(a);
  }
  card.append(foot);
  return card;
}

function renderDeep() {
  $("#deep-count").textContent = deepReads.length ? deepReads.length + " 篇" : "";
  if (!deepReads.length) {
    deepList.replaceChildren(node("p", "note", "本期暂无已完成的精读。"));
    return;
  }
  deepList.replaceChildren(...deepReads.map(renderDeepCard));
}

function renderCandidate(article, index) {
  const deep = deepForCandidate(article);
  const picked = selectedIds.has(article.id);
  const row = node("li", "cand" + (deep ? " is-deep" : "") + (picked && !deep ? " is-picked" : ""));
  row.id = "cand-" + article.id;
  row.append(node("span", "cand-no", String(index + 1).padStart(2, "0")));

  const label = node("label", "select-control");
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = picked;
  checkbox.setAttribute("aria-label", "选择精读：" + article.title);
  checkbox.addEventListener("change", () => {
    if (checkbox.checked) selectedIds.add(article.id); else selectedIds.delete(article.id);
    saveSelection();
    updateSelection();
  });
  label.append(checkbox, node("span", "checkmark", picked ? "✓" : ""));
  row.append(label);

  const short = condensed?.candidate_short?.[article.id];
  const body = node("div", "cand-body");
  const h = node("h3", "cand-title");
  const url = safeUrl(article.url);
  if (url) {
    const a = node("a", "", short?.title || article.title || "未命名新闻");
    a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer";
    h.append(a);
  } else h.textContent = short?.title || article.title || "未命名新闻";
  body.append(h);
  const point = short?.point || article.summary;
  if (point) body.append(node("p", "cand-point", point));
  const meta = node("div", "cand-meta");
  for (const t of [article.source, shortDate(article.published), article.region].filter(Boolean)) meta.append(node("span", "", t));
  body.append(meta);
  row.append(body);

  const side = node("div", "cand-side");
  if (deep) {
    const n = deepIndex(deep);
    const a = node("a", "state state-deep", "已精读 → " + String(n).padStart(2, "0"));
    a.href = "#deep-" + n;
    a.title = "查看精读第 " + n + " 篇";
    side.append(a);
  } else if (picked) {
    side.append(node("span", "state state-picked", "已勾选"));
  }
  row.append(side);
  return row;
}

function selectedArticles() { return articles.filter((a) => selectedIds.has(a.id)); }
function updateSelection() {
  const chosen = selectedArticles();
  if (JSON.stringify(chosen.map((i) => i.id)) !== JSON.stringify(confirmedIds)) confirmedIds = [];
  count.textContent = "已选 " + chosen.length + " 条";
  confirmButton.disabled = generating || chosen.length === 0;
  confirmButton.textContent = previewActive ? "可再次生成" : "确认并生成精读";
  if (restoreButton) restoreButton.hidden = !previewActive;
  downloadButton.disabled = chosen.length === 0;
  clearButton.disabled = chosen.length === 0;
  const visible = articles
    .map((a, i) => [a, i])
    .filter(([a]) => filter === "all" || (filter === "deep" ? !!deepForCandidate(a) : !deepForCandidate(a)));
  list.replaceChildren(...visible.map(([a, i]) => renderCandidate(a, i)));
  $("#cand-count").textContent = articles.length ? articles.length + " 条" : "";
  renderFlow();
}

function renderFlow() {
  const matched = articles.filter((a) => deepForCandidate(a)).length;
  const manual = deepReads.filter((d) => !candidateForDeep(d)).length;
  $("#flow-candidates").textContent = String(articles.length);
  $("#flow-deep").textContent = String(deepReads.length);
  const legend = $("#flow-legend");
  const items = [];
  const mk = (n, text) => { const li = node("li"); li.append(node("b", "", String(n)), document.createTextNode(" " + text)); return li; };
  if (deepReads.length) {
    items.push(mk(matched, "条候选已进入精读"));
    if (manual) items.push(mk(manual, "篇精读不在本期候选"));
    const hi = deepReads.filter((d) => d.balcony_relevance === "高").length;
    const mid = deepReads.filter((d) => d.balcony_relevance === "中").length;
    const low = deepReads.filter((d) => d.balcony_relevance === "低").length;
    if (hi + mid + low) items.push(mk("", "阳台关联 高 " + hi + " · 中 " + mid + " · 低 " + low));
  }
  legend.replaceChildren(...items);
  document.querySelectorAll(".filter").forEach((b) => {
    const f = b.dataset.filter;
    const n = f === "all" ? articles.length : f === "deep" ? matched : articles.length - matched;
    b.textContent = (f === "all" ? "全部" : f === "deep" ? "已精读" : "未精读") + " " + n;
  });
}

function exportPayload() {
  return {
    report_date: reportDate,
    action: READING_PROMPT,
    selected_for_deep_reading: selectedArticles().map(({ id, title, source, published, category, region, summary, meaning, url }) => ({ id, title, source, published, category, region, summary, meaning, url })),
  };
}
function requestText(payload) {
  return "<!-- deep-read-request -->\n```json\n" + JSON.stringify(payload, null, 2) + "\n```\n";
}
function isPreviewPayload(data) {
  return Boolean(data && data.status === "preview" && /^\d{4}-\d{2}-\d{2}$/.test(data.report_date || "") && Array.isArray(data.deep_reads) && data.deep_reads.length > 0 && data.deep_reads.length <= 20);
}
function storedPreview(date) {
  try { return JSON.parse(sessionStorage.getItem(PREVIEW_KEY + date) || "null"); } catch { return null; }
}
function applyPreview(data) {
  if (!isPreviewPayload(data)) return false;
  deepReads = data.deep_reads.filter((item) => item && typeof item === "object").map((item) => ({ ...item, condensed: true }));
  previewActive = true;
  try { sessionStorage.setItem(PREVIEW_KEY + data.report_date, JSON.stringify(data)); } catch {}
  renderDeep();
  updateSelection();
  setStatus("精读已显示在本页。这只是当前浏览器里的结果，仓库里已发布的精读没有被替换。要让所有访客看到，还需要另一步把这份结果写入仓库并合并。", "status");
  return true;
}
async function deepReadEndpoint() {
  const data = await fetchJson("./data/deep-read-endpoint.json");
  const url = data && typeof data.url === "string" ? data.url.trim() : "";
  if (!url) return "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:") return parsed.href;
    if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) return parsed.href;
  } catch {}
  return "";
}
confirmButton.addEventListener("click", async () => {
  const payload = exportPayload();
  if (generating || !payload.report_date || !payload.selected_for_deep_reading.length) return;
  if (payload.selected_for_deep_reading.length > MAX_DEEP_READ_SELECTION) {
    setStatus("一次最多提交 " + MAX_DEEP_READ_SELECTION + " 篇。请减少勾选后再确认。已发布精读没有改变。", "status warning");
    return;
  }
  generating = true;
  updateSelection();
  setStatus("正在阅读原文并生成精读。这一步只更新本页，不会替换所有访客看到的已发布精读。", "status");
  try {
    const endpoint = await deepReadEndpoint();
    if (!endpoint) {
      setStatus("生成服务还没有接上。Gemini 密钥放在 Cloudflare Worker 的 GEMINI_API_KEY，接收端还没有部署，所以这次没有发送。已发布精读没有改变。", "status warning");
      return;
    }
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !applyPreview(data)) {
      setStatus((data && data.error) || "生成没有完成。已发布精读没有改变。", "status warning");
    }
  } catch {
    setStatus("没有连上生成服务。已发布精读没有改变。", "status warning");
  } finally {
    generating = false;
    updateSelection();
  }
});
if (restoreButton) restoreButton.addEventListener("click", async () => {
  previewActive = false;
  try { sessionStorage.removeItem(PREVIEW_KEY + reportDate); } catch {}
  if (currentWeekData) await loadDeepReads(currentWeekData);
  renderDeep();
  updateSelection();
  setStatus("已恢复这个浏览器里看到的已发布精读。仓库里的文件没有被这次生成改过。", "status");
});
downloadButton.addEventListener("click", () => {
  const payload = exportPayload();
  if (!payload.selected_for_deep_reading.length) return;
  const blob = new Blob([requestText(payload)], { type: "text/markdown" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "deep-read-request-" + reportDate + ".md";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
clearButton.addEventListener("click", () => { selectedIds.clear(); saveSelection(); updateSelection(); });
document.querySelectorAll(".filter").forEach((b) => b.addEventListener("click", () => {
  filter = b.dataset.filter;
  document.querySelectorAll(".filter").forEach((x) => { x.classList.toggle("active", x === b); x.setAttribute("aria-pressed", String(x === b)); });
  updateSelection();
}));
document.addEventListener("click", (e) => {
  const a = e.target.closest('a[href^="#deep-"], a[href^="#cand-"]');
  if (!a) return;
  const target = document.getElementById(a.getAttribute("href").slice(1));
  if (!target) return;
  if (target.classList.contains("cand") && target.hidden) return;
  target.classList.add("flash");
  setTimeout(() => target.classList.remove("flash"), 1600);
});

async function fetchJson(path) {
  try { const r = await fetch(path, { cache: "no-store" }); return r.ok ? await r.json() : null; } catch { return null; }
}
async function loadDeepReads(data) {
  deepReads = []; condensed = null;
  const date = typeof data?.report_date === "string" ? data.report_date : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const c = await fetchJson("./data/condensed-" + date + ".json");
  if (c && Array.isArray(c.deep_reads)) {
    condensed = c;
    deepReads = c.deep_reads.map((d) => ({ ...d, condensed: true }));
    return;
  }
  const full = await fetchJson("./data/deep-reading-" + date + ".json");
  if (Array.isArray(full)) deepReads = full;
}
function setReportDate(data) {
  reportDate = data?.report_date || "";
  const t = $("#report-date");
  if (!t) return;
  t.dateTime = reportDate;
  t.textContent = data?.week_start && data?.week_end ? data.week_start + " 至 " + data.week_end : (reportDate || "尚无周报");
}
async function showWeek(data, weekKey) {
  activeWeek = weekKey;
  currentWeekData = data;
  previewActive = false;
  setReportDate(data);
  await loadDeepReads(data);
  articles = Array.isArray(data?.items) ? data.items.filter((i) => i && typeof i.id === "string") : [];
  selectedIds = loadSelection(activeWeek);
  selectedIds = new Set([...selectedIds].filter((id) => articles.some((a) => a.id === id)));
  confirmedIds = [];
  renderDeep();
  updateSelection();
  const preview = storedPreview(reportDate);
  if (isPreviewPayload(preview)) applyPreview(preview);
}

function draftIssueNumber() {
  const value = new URLSearchParams(location.search).get("draft");
  return /^[1-9]\d{0,6}$/.test(value || "") ? value : "";
}
function isDraftPayload(data) {
  return Boolean(data && data.status === "draft" && /^\d{4}-\d{2}-\d{2}$/.test(data.report_date || "") && Array.isArray(data.deep_reads) && data.deep_reads.length <= 20);
}
async function fetchDraft(issueNumber) {
  const local = await fetchJson("./data/drafts/issue-" + issueNumber + ".json");
  if (isDraftPayload(local)) return local;
  try {
    const remote = "https://raw.githubusercontent.com/" + REPO + "/draft-deep-read-" + issueNumber + "/data/drafts/issue-" + issueNumber + ".json";
    const response = await fetch(remote, { cache: "no-store" });
    if (!response.ok) return null;
    const data = await response.json();
    return isDraftPayload(data) ? data : null;
  } catch {
    return null;
  }
}
async function showDraft(issueNumber) {
  const draft = await fetchDraft(issueNumber);
  if (!draft) {
    setStatus("没有找到第 " + issueNumber + " 号精读草稿。已发布的精读保持不变。", "status warning");
    return;
  }
  if (draft.report_date !== activeWeek && [...weekSelect.options].some((option) => option.value === draft.report_date)) {
    const data = await fetchJson("./data/archive/" + draft.report_date + ".json");
    if (data) {
      weekSelect.value = draft.report_date;
      await showWeek(data, draft.report_date);
    }
  }
  deepReads = draft.deep_reads.filter((item) => item && typeof item === "object").map((item) => ({ ...item, condensed: true }));
  renderDeep();
  updateSelection();
  setStatus("正在查看 issue #" + issueNumber + " 的待确认草稿（" + draft.report_date + "）。这不是已发布精读。去掉地址里的 draft 参数后，页面仍是已发布内容。", "status warning");
}
async function loadReview() {
  const index = (await fetchJson("./data/archive-index.json")) || { weeks: [] };
  const weeks = [...(Array.isArray(index.weeks) ? index.weeks : []), ...unavailableWeeks].sort((a, b) => b.report_date.localeCompare(a.report_date));
  const current = weeks.find((w) => !w.unavailable);
  weekSelect.replaceChildren(...weeks.map((w) => {
    const o = document.createElement("option");
    o.value = w.unavailable ? "unavailable:" + w.report_date : w.report_date;
    o.textContent = w.week_start + " 至 " + w.week_end + (w.unavailable ? " · 档案不可恢复" : " · " + w.item_count + " 条");
    return o;
  }));
  weekSelect.disabled = weeks.length === 0;
  const data = await fetchJson(current ? "./data/archive/" + current.report_date + ".json" : "./data/review.json");
  if (!data) { setStatus("暂时无法载入新闻列表，请稍后刷新。", "status warning"); return; }
  if (current) weekSelect.value = current.report_date;
  await showWeek(data, current ? current.report_date : "current");
  const draftNo = draftIssueNumber();
  if (draftNo) await showDraft(draftNo);
}
weekSelect.addEventListener("change", async () => {
  if (weekSelect.value.startsWith("unavailable:")) {
    articles = []; deepReads = []; condensed = null; selectedIds = new Set(); confirmedIds = [];
    setReportDate({ week_start: "2026-12-01", week_end: "2026-12-07" });
    setStatus("该周候选没有被历史任务保存，无法恢复。", "status warning");
    renderDeep(); updateSelection();
    return;
  }
  const data = await fetchJson("./data/archive/" + weekSelect.value + ".json");
  if (!data) { setStatus("无法载入所选周报归档。", "status warning"); return; }
  setStatus("");
  await showWeek(data, weekSelect.value);
});
loadReview();
