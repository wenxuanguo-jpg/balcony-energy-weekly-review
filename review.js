const STORAGE_KEY_PREFIX = "balcony-energy-weekly-review-v1:";
const list = document.querySelector("#article-list");
const status = document.querySelector("#status");
const count = document.querySelector("#selection-count");
const confirmButton = document.querySelector("#confirm-selection");
const downloadButton = document.querySelector("#download-selection");
const clearButton = document.querySelector("#clear-selection");
const candidateViewButton = document.querySelector("#candidate-view-button");
const deepViewButton = document.querySelector("#deep-view-button");
const candidateView = document.querySelector("#candidate-view");
const deepView = document.querySelector("#deep-view");
const deepList = document.querySelector("#deep-list");
const deepEyebrow = document.querySelector("#deep-eyebrow");
const weekSelect = document.querySelector("#week-select");
let articles = [];
let selectedIds = new Set();
let deepReads = [];
let deepReadFileLoaded = false;
let candidateStatusText = "";
let candidateStatusClass = "status";
let confirmedIds = [];
let activeWeek = "current";

const unavailableWeeks = [
  { report_date: "2026-12-01", week_start: "2026-12-01", week_end: "2026-12-07", unavailable: true },
];

function loadSelection(week = activeWeek) {
  try {
    const key = `${STORAGE_KEY_PREFIX}${week}`;
    const stored = localStorage.getItem(key);
    const value = JSON.parse(stored ?? localStorage.getItem("balcony-energy-weekly-review-v1") ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((id) => typeof id === "string") : []);
  } catch { return new Set(); }
}
function saveSelection() { localStorage.setItem(`${STORAGE_KEY_PREFIX}${activeWeek}`, JSON.stringify([...selectedIds])); }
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
  if (JSON.stringify(chosen.map((item) => item.id)) !== JSON.stringify(confirmedIds)) confirmedIds = [];
  count.textContent = `已选 ${chosen.length} 条`;
  confirmButton.disabled = chosen.length === 0;
  confirmButton.textContent = confirmedIds.length ? "选择已变化，重新确认" : "确认并复制精读请求";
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
  if (item.region) meta.append(node("span", "", item.region));
  if (item.relevance) meta.append(node("span", "", item.relevance));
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
  if (deepReadFileLoaded) {
    deepEyebrow.textContent = `本周精读 · ${deepReads.length} 篇`;
    deepList.replaceChildren(...(deepReads.length
      ? deepReads.map(renderDeepRead)
      : [node("p", "deep-empty", "本周精读文件里还没有篇目。")]));
    return;
  }
  const chosen = selectedArticles();
  const confirmed = confirmedIds.length > 0 && JSON.stringify(chosen.map((item) => item.id)) === JSON.stringify(confirmedIds);
  deepEyebrow.textContent = confirmed ? `已确认 · ${chosen.length} 条待精读` : "精读预览 · 尚未确认";
  if (!chosen.length) {
    deepList.replaceChildren(node("p", "deep-empty", "先回到“上周候选”勾选条目。确认后，这里会显示已确认的精读请求。"));
    return;
  }
  if (!confirmed) {
    deepList.replaceChildren(node("p", "deep-empty", "所选新闻尚未确认。确认前不会开始精读。"));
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
  if (showDeep) {
    status.textContent = deepReadFileLoaded
      ? `本周精读 ${deepReads.length} 篇已完成。候选仍可勾选；确认候选不会在这些精读后面追加待精读。`
      : "确认后的请求状态。把已复制的请求发回当前聊天后，才会开始核对原文全文。";
    status.className = "status";
  } else if (
    status.textContent.startsWith("本周精读") ||
    status.textContent.startsWith("精读请求已复制。本周精读") ||
    status.textContent.startsWith("浏览器未允许复制，请下载清单。本周精读") ||
    status.textContent.startsWith("确认后的请求状态") ||
    status.textContent.startsWith("精读示例用于展示结构")
  ) {
    status.textContent = candidateStatusText;
    status.className = candidateStatusClass;
  }
}
function showCandidateStatus(text, className = "status") {
  candidateStatusText = text;
  candidateStatusClass = className;
  if (!deepView.hidden && deepReadFileLoaded) {
    status.textContent = `本周精读 ${deepReads.length} 篇已完成。候选仍可勾选；确认候选不会在这些精读后面追加待精读。`;
    status.className = "status";
    return;
  }
  status.textContent = text;
  status.className = className;
}
async function loadDeepReads(data) {
  deepReadFileLoaded = false;
  const reportDate = typeof data.report_date === "string" ? data.report_date : "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) {
    try {
      const deepResponse = await fetch(`./data/deep-reading-${reportDate}.json`, { cache: "no-store" });
      if (deepResponse.ok) {
        const parsed = await deepResponse.json();
        if (Array.isArray(parsed)) {
          deepReads = parsed;
          deepReadFileLoaded = true;
          return;
        }
      }
    } catch { /* 网络或解析失败时改用周报内示例。 */ }
  }
  deepReads = Array.isArray(data.deep_reading_examples) ? data.deep_reading_examples : [];
}
function exportPayload() {
  return {
    report_date: document.querySelector("#report-date").dateTime,
    action: "请对以下新闻逐篇阅读原文全文，核对数据和口径，再分析其对家庭光伏与储能的影响、适用边界及待核实问题。不要只复述候选摘要。",
    selected_for_deep_reading: selectedArticles().map(({ id, title, source, published, category, region, summary, meaning, url }) => ({ id, title, source, published, category, region, summary, meaning, url })),
  };
}

confirmButton.addEventListener("click", async () => {
  const payload = exportPayload();
  confirmedIds = payload.selected_for_deep_reading.map((item) => item.id);
  const request = `${payload.action}\n\n周报日期：${payload.report_date}\n\n${payload.selected_for_deep_reading.map((item, index) => `${index + 1}. ${item.title}\n来源：${item.source}${item.published ? `｜${item.published.slice(0, 10)}` : ""}\n候选摘要：${item.summary}\n看点：${item.meaning}\n原文：${item.url}`).join("\n\n")}`;
  let copied = false;
  try {
    await navigator.clipboard.writeText(request);
    copied = true;
  } catch { copied = false; }
  confirmButton.textContent = "已确认 · 可再次复制请求";
  updateDeepView();
  setView("deep");
  if (deepReadFileLoaded) {
    status.textContent = copied
      ? "精读请求已复制。本周精读仍只显示已完成的篇目，不会追加待精读。"
      : "浏览器未允许复制，请下载清单。本周精读仍只显示已完成的篇目。";
    status.className = copied ? "status" : "status warning";
  } else {
    status.textContent = copied
      ? "精读请求已复制。将请求发回当前聊天后，才会开始精读。"
      : "浏览器未允许复制，请下载清单并将内容发回当前聊天。";
    status.className = copied ? "status" : "status warning";
  }
});
downloadButton.addEventListener("click", () => {
  if (!confirmedIds.length) {
    status.textContent = "请先确认精读请求，再下载已确认的请求。";
    status.className = "status warning";
    return;
  }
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
    const indexResponse = await fetch("./data/archive-index.json", { cache: "no-store" });
    const index = indexResponse.ok ? await indexResponse.json() : { weeks: [] };
    const weeks = [...(Array.isArray(index.weeks) ? index.weeks : []), ...unavailableWeeks]
      .sort((a, b) => b.report_date.localeCompare(a.report_date));
    const current = weeks.find((week) => !week.unavailable);
    const options = weeks.map((week) => {
      const option = document.createElement("option");
      option.value = week.unavailable ? `unavailable:${week.report_date}` : week.report_date;
      option.textContent = `${week.week_start} 至 ${week.week_end}${week.unavailable ? " · 档案不可恢复" : ` · ${week.item_count} 条`}`;
      return option;
    });
    if (!current) {
      const option = document.createElement("option");
      option.value = "current";
      option.textContent = "当前候选";
      options.unshift(option);
    }
    weekSelect.replaceChildren(...options);
    weekSelect.disabled = weeks.length === 0;
    const selectedPath = current ? `./data/archive/${current.report_date}.json` : "./data/review.json";
    const response = await fetch(selectedPath, { cache: "no-store" });
    if (!response.ok) throw new Error("unavailable");
    const data = await response.json();
    await loadDeepReads(data);
    articles = Array.isArray(data.items) ? data.items.filter((item) => item && typeof item.id === "string") : [];
    const date = document.querySelector("#report-date");
    date.dateTime = data.report_date || "";
    date.textContent = data.week_start && data.week_end ? `${data.week_start} 至 ${data.week_end}` : (data.report_date || "尚无周报");
    const issues = Number(data.collection_issue_count || 0);
    showCandidateStatus(
      data.preview
        ? `交互预览：以下 ${articles.length} 条为样例新闻，不代表正式周报。`
        : data.archive_status === "unavailable"
        ? (data.archive_message || "本期候选没有归档，暂时无法展示真实新闻。")
        : articles.length
        ? `${articles.length} 条候选新闻${issues ? `；本期有 ${issues} 个来源采集异常` : ""}`
        : "本期没有候选新闻。新一周周报准备后会在这里更新。",
      (issues || data.archive_status === "unavailable") ? "status warning" : "status",
    );
    if (current) {
      activeWeek = current.report_date;
      weekSelect.value = current.report_date;
      selectedIds = loadSelection(activeWeek);
    }
    selectedIds = new Set([...selectedIds].filter((id) => articles.some((article) => article.id === id)));
    saveSelection();
    updateSelection();
  } catch {
    showCandidateStatus("暂时无法载入新闻列表，请稍后刷新。", "status warning");
  }
}

weekSelect.addEventListener("change", async () => {
  if (weekSelect.value.startsWith("unavailable:")) {
    activeWeek = weekSelect.value;
    selectedIds = loadSelection(activeWeek);
    articles = [];
    deepReads = [];
    deepReadFileLoaded = false;
    document.querySelector("#report-date").dateTime = "";
    document.querySelector("#report-date").textContent = "2026-12-01 至 2026-12-07";
    showCandidateStatus("该周候选没有被历史任务保存，无法恢复；此处不会用其他新闻补档。", "status warning");
    confirmedIds = [];
    updateSelection();
    return;
  }
  try {
    const response = await fetch(`./data/archive/${weekSelect.value}.json`, { cache: "no-store" });
    if (!response.ok) throw new Error("unavailable");
    const data = await response.json();
    activeWeek = weekSelect.value;
    selectedIds = loadSelection(activeWeek);
    articles = Array.isArray(data.items) ? data.items.filter((item) => item && typeof item.id === "string") : [];
    await loadDeepReads(data);
    const date = document.querySelector("#report-date");
    date.dateTime = data.report_date || "";
    date.textContent = data.week_start && data.week_end ? `${data.week_start} 至 ${data.week_end}` : (data.report_date || "尚无周报");
    const issues = Number(data.collection_issue_count || 0);
    showCandidateStatus(
      `${articles.length} 条历史候选${issues ? `；本期有 ${issues} 个来源采集异常` : ""}`,
      issues ? "status warning" : "status",
    );
    selectedIds = new Set([...selectedIds].filter((id) => articles.some((article) => article.id === id)));
    saveSelection();
    confirmedIds = [];
    updateSelection();
  } catch {
    showCandidateStatus("无法载入所选周报归档。", "status warning");
  }
});
loadReview();
