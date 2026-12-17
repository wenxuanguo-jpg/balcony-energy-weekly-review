import assert from "node:assert/strict";
import test from "node:test";
import { READING_PROMPT, SYSTEM_PROMPT, buildPrompt, generatePreview, publicUrlProblem } from "../src/deep_read.js";

const article = {
  id: "item1",
  title: "标题",
  source: "pv magazine",
  published: "2026-12-15",
  category: "产品发布",
  region: "德国",
  summary: "候选摘要",
  meaning: "看点",
  url: "https://example.com/story",
};

function payload(url = article.url) {
  return { report_date: "2026-12-21", action: READING_PROMPT, selected_for_deep_reading: [{ ...article, url }] };
}

test("prompt keeps the original reading instruction and card fields", () => {
  assert.equal(READING_PROMPT, "请对以下新闻逐篇阅读原文全文，核对数据和口径，再分析其对家庭光伏与储能的影响、适用边界及待核实问题。不要只复述候选摘要。");
  assert.match(SYSTEM_PROMPT, /不要改版式和字段/);
  assert.match(SYSTEM_PROMPT, /conclusion 一句，写对家庭光伏与储能的影响/);
  assert.match(SYSTEM_PROMPT, /note 写适用边界和待核实问题/);
  const prompt = buildPrompt(
    { report_date: "2026-12-21", items: [{ ...article, normUrl: article.url }] },
    [{ ok: true, text: "原文说容量是 5 kWh。", error: "" }],
  );
  assert.match(prompt, new RegExp(READING_PROMPT));
  assert.match(prompt, /原文说容量是 5 kWh。/);
});

test("private urls never call the model", async () => {
  for (const url of ["http://127.0.0.1/latest/meta-data", "http://169.254.169.254/", "http://localhost/admin"]) {
    assert.equal(publicUrlProblem(url), "链接不是公开网页");
  }
  await assert.rejects(
    () => generatePreview(payload("http://127.0.0.1/secret"), {
      apiKey: "should-not-be-sent",
      skipFetch: true,
      complete: () => { throw new Error("model was called"); },
    }),
    /没有|公开网页/,
  );
});

test("fixture preview keeps the candidate url and does not need a key", async () => {
  const preview = await generatePreview(payload(), {
    skipFetch: true,
    model: "gemini-2.5-flash",
    complete: () => [{
      url: "https://example.com/story",
      title: "<script>坏</script>短标题",
      balcony_relevance: "高",
      conclusion: "对家庭储能有影响。",
      balcony_link: "和阳台储能直接相关。",
      facts: ["事实一", "事实二", "事实三", "多余"],
      note: "",
    }],
  });
  assert.equal(preview.status, "preview");
  assert.equal(preview.deep_reads[0].url, "https://example.com/story");
  assert.equal(preview.deep_reads[0].facts.length, 3);
  assert.equal(preview.deep_reads[0].title.includes("<script>"), false);
  assert.match(preview.deep_reads[0].note, /原文未能抓取/);
  assert.equal(JSON.stringify(preview).includes("should-not-be-sent"), false);
});
