const STORAGE_KEY = "balcony-energy-weekly-review-v1";
const list = document.querySelector("#article-list");
const status = document.querySelector("#status");
const count = document.querySelector("#selection-count");
const copyButton = document.querySelector("#copy-selection");
const downloadButton = document.querySelector("#download-selection");
const clearButton = document.querySelector("#clear-selection");
const candidateViewButton = document.querySelector("#candidate-view-button");
const deepViewButton = document.querySelector("#deep-view-button");
const candidateView = document.querySelector("#candidate-view");
const deepView = document.querySelector("#deep-view");
const deepList = document.querySelector("#deep-list");
const deepEyebrow = document.querySelector("#deep-eyebrow");
let articles = [];
let selectedIds = new Set();
let deepReads = [];

function loadSelection() {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return new Set(Array.isArray(value) ? value.filter((id) => typeof id === "string") : []);
  } catch { return new Set(); }
}
function saveSelection() { localStorage.setItem(STORAGE_KEY, JSON.stringify([...selectedIds])); }
function node(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text !== undefined) item.textContent = text;
  return item;
}
function safeUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.href : "";
  } catch { return ""; }
}
function renderArticle(article) {
  const row = node("article", "article");
  const label = node("label", "select-control");
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = selectedIds.has(article.id);
  checkbox.setAttribute("aria-label", `选择精读：${article.title}`);
  checkbox.addEventListener("change", () => {
    if (checkbox.checked) selectedIds.add(article.id);
    else selectedIds.delete(article.id);
    saveSelection();
    updateSelection();
  });
  label.append(checkbox, node("span", "checkmark", checkbox.checked ? "✓" : ""));

  const body = node("div", "article-content");
  const meta = node("div", "meta");
  if (article.category) meta.append(node("span", "tag", article.category));
  if (article.source) meta.append(node("span", "", article.source));
  if (article.published) meta.append(node("time", "", article.published.slice(0, 10)));
  if (article.region) meta.append(node("span", "", article.region));
  body.append(meta, node("h2", "", article.title || "未命名新闻"));
  if (article.summary) body.append(node("p", "summary", article.summary));
  if (article.meaning) {
    const meaning = node("p", "meaning");
    meaning.append(node("strong", "", "看点："), document.createTextNode(article.meaning));
    body.append(meaning);
  }
  const side = node("div", "article-side");
  const url = safeUrl(article.url);
  if (url) {
    const link = node("a", "", "查看原文");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    side.append(link);
  }
  side.append(node("span", "", selectedIds.has(article.id) ? "已选精读" : "候选新闻"));
  row.append(label, body, side);
  return row;
}
function selectedArticles() { return articles.filter((article) => selectedIds.has(article.id)); }
function updateSelection() {
  const chosen = selectedArticles();
  count.textContent = `已选 ${chosen.length} 条`;
  copyButton.disabled = chosen.length === 0;
  downloadButton.disabled = chosen.length === 0;
  clearButton.disabled = chosen.length === 0;
  list.replaceChildren(...articles.map(renderArticle));
  updateDeepView();
}
function renderDeepRead(item) {
  const article = node("article", "deep-article");
  const header = node("div", "deep-article-header");
  const heading = document.createElement("div");
  const meta = node("div", "meta");
  meta.append(node("span", "tag", item.category), node("span", "", item.source), node("time", "", item.published));
  heading.append(meta, node("h3", "", item.title));
  const sourceUrl = safeUrl(item.url);
  if (sourceUrl) {
    const link = node("a", "", "打开原文");
    link.href = sourceUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    header.append(heading, link);
  } else header.append(heading);

  const claim = node("div", "deep-claim");
  claim.append(node("strong", "", "核心结论"), node("p", "", item.claim));
  const grid = node("div", "deep-grid");
  const sections = [
    ["原文事实", item.facts],
    ["对家庭储能的影响", item.implications],
    ["适用边界", item.caveats],
    ["后续核实", item.to_verify],
  ];
  for (const [title, lines] of sections) {
    const section = node("section", "deep-section");
    section.append(node("h4", "", title));
    if (title === "对家庭储能的影响") section.append(node("p", "", lines));
    else {
      const ul = document.createElement("ul");
      for (const line of lines) ul.append(node("li", "", line));
      section.append(ul);
    }
    grid.append(section);
  }
  article.append(header, claim, grid, node("span", "deep-status", item.status));
  return article;
}
function renderPendingRead(item) {
  const article = node("article", "deep-article pending-read");
  const header = node("div", "deep-article-header");
  const heading = document.createElement("div");
  const meta = node("div", "meta");
  if (item.category) meta.append(node("span", "tag", item.category));
  if (item.source) meta.append(node("span", "", item.source));
  if (item.published) meta.append(node("time", "", item.published.slice(0, 10)));
  heading.append(meta, node("h3", "", item.title || "未命名新闻"));
  const sourceUrl = safeUrl(item.url);
  if (sourceUrl) {
    const link = node("a", "", "打开原文");
    link.href = sourceUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    header.append(heading, link);
  } else header.append(heading);

  const note = node("p", "pending-note", "尚未完成全文精读。正式分析会先核对原文数据、口径和结论，再补充对家庭储能的具体影响。");
  const grid = node("div", "deep-grid pending-grid");
  for (const title of ["原文事实", "对家庭储能的影响", "适用边界", "后续核实"]) {
    const section = node("section", "deep-section");
    section.append(node("h4", "", title), node("p", "", "阅读原文后整理"));
    grid.append(section);
  }
  article.append(header, note, grid, node("span", "deep-status", "待精读 · 当前仅展示候选摘要"));
  return article;
}
function updateDeepView() {
  const chosen = selectedArticles();
  deepEyebrow.textContent = chosen.length ? `精读预览 · 已选 ${chosen.length} 条` : "精读预览 · 尚未选择新闻";
  if (!chosen.length) {
    deepList.replaceChildren(node("p", "deep-empty", "还没有选中的新闻。回到“候选新闻”勾选条目后，这里会按选择展示精读内容或待精读结构。"));
    return;
  }
  const examplesById = new Map(deepReads.map((item) => [item.id, item]));
  deepList.replaceChildren(...chosen.map((item) => {
    const example = examplesById.get(item.id);
    return example ? renderDeepRead(example) : renderPendingRead(item);
  }));
}
function setView(view) {
  const showDeep = view === "deep";
  candidateView.hidden = showDeep;
  deepView.hidden = !showDeep;
  candidateViewButton.classList.toggle("active", !showDeep);
  deepViewButton.classList.toggle("active", showDeep);
  candidateViewButton.setAttribute("aria-pressed", String(!showDeep));
  deepViewButton.setAttribute("aria-pressed", String(showDeep));
  if (showDeep) status.textContent = "精读示例用于展示结构；正式精读时会基于原文全文逐项核对。";
  else if (status.textContent.startsWith("精读示例用于展示结构")) status.textContent = "";
}
function exportPayload() {
  return {
    report_date: document.querySelector("#report-date").dateTime,
    selected_for_deep_reading: selectedArticles().map(({ id, title, source, published, category, region, summary, meaning, url }) => ({ id, title, source, published, category, region, summary, meaning, url })),
  };
}

copyButton.addEventListener("click", async () => {
  const payload = exportPayload();
  const lines = payload.selected_for_deep_reading.map((item) =>
    `- ${item.title}\n  来源：${item.source}${item.published ? `｜${item.published.slice(0, 10)}` : ""}\n  摘要：${item.summary}\n  原文：${item.url}`,
  );
  try {
    await navigator.clipboard.writeText(`待精读新闻（${payload.report_date}）\n\n${lines.join("\n\n")}`);
    status.textContent = "精读清单已复制。";
    status.className = "status";
  } catch {
    status.textContent = "浏览器未允许复制，请使用“下载清单”。";
    status.className = "status warning";
  }
});
downloadButton.addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(exportPayload(), null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `weekly-deep-reading-${document.querySelector("#report-date").dateTime}.json`;
  link.click();
  URL.revokeObjectURL(link.href);
});
clearButton.addEventListener("click", () => {
  selectedIds.clear();
  saveSelection();
  updateSelection();
});
candidateViewButton.addEventListener("click", () => setView("candidate"));
deepViewButton.addEventListener("click", () => setView("deep"));

async function loadReview() {
  selectedIds = loadSelection();
  try {
    const response = await fetch("./data/review.json", { cache: "no-store" });
    if (!response.ok) throw new Error("unavailable");
    const data = await response.json();
    deepReads = Array.isArray(data.deep_reading_examples) ? data.deep_reading_examples : [];
    deepList.replaceChildren(...deepReads.map(renderDeepRead));
    articles = Array.isArray(data.items) ? data.items.filter((item) => item && typeof item.id === "string") : [];
    const date = document.querySelector("#report-date");
    date.dateTime = data.report_date || "";
    date.textContent = data.preview ? "样例新闻" : (data.report_date || "尚无周报");
    const issues = Number(data.collection_issue_count || 0);
    status.textContent = data.preview
      ? `交互预览：以下 ${articles.length} 条为样例新闻，不代表正式周报。`
      : articles.length
      ? `${articles.length} 条候选新闻${issues ? `；本期有 ${issues} 个来源采集异常` : ""}`
      : "本期没有候选新闻。新一周周报准备后会在这里更新。";
    status.className = issues ? "status warning" : "status";
    selectedIds = new Set([...selectedIds].filter((id) => articles.some((article) => article.id === id)));
    saveSelection();
    updateSelection();
  } catch {
    status.textContent = "暂时无法载入新闻列表，请稍后刷新。";
    status.className = "status warning";
  }
}
loadReview();
