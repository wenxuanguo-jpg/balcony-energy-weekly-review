#!/usr/bin/env python3
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
from email.message import Message
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import deep_read


def article(index, url=None):
    return {
        "id": f"item{index}",
        "title": f"标题{index}",
        "source": "pv magazine",
        "published": "2026-12-15",
        "category": "产品发布",
        "region": "德国",
        "summary": "候选摘要",
        "meaning": "看点",
        "url": url or f"https://example.com/story-{index}",
    }


def request_body(items, report_date="2026-12-21"):
    payload = {"report_date": report_date, "selected_for_deep_reading": items}
    return "<!-- deep-read-request -->\n```json\n" + json.dumps(payload, ensure_ascii=False) + "\n```\n"


def model_item(item, **overrides):
    data = {
        "url": item["url"],
        "title": "短标题" + item["id"],
        "balcony_relevance": "高",
        "conclusion": "一句结论。",
        "balcony_link": "和阳台储能直接相关。",
        "facts": ["事实一", "事实二", "事实三", "多余的一条"],
        "note": "",
    }
    data.update(overrides)
    return data


class DeepReadTests(unittest.TestCase):
    def test_parse_issue_form_uses_the_pasted_json(self):
        text = "### 精选内容\n\n" + request_body([article(1)])
        parsed = deep_read.parse_request(text)
        self.assertEqual(parsed["report_date"], "2026-12-21")
        self.assertEqual(parsed["items"][0]["id"], "item1")
        self.assertEqual(parsed["items"][0]["url"], "https://example.com/story-1")

    def test_parse_rejects_too_many_items_and_private_urls(self):
        with self.assertRaises(deep_read.DeepReadError):
            deep_read.parse_request(request_body([article(i) for i in range(16)]))
        with self.assertRaises(deep_read.DeepReadError):
            deep_read.parse_request(request_body([article(1, "javascript:alert(1)")]))
        with self.assertRaises(deep_read.DeepReadError):
            deep_read.parse_request(request_body([article(1, "http://user:secret@example.com/a")]))

    def test_private_targets_never_call_the_model_or_the_network(self):
        def boom(*_args, **_kwargs):
            raise AssertionError("network")

        for url in ("http://127.0.0.1/latest/meta-data", "http://169.254.169.254/", "http://localhost/admin"):
            fetched = deep_read.fetch_article(url, opener=boom)
            self.assertFalse(fetched["ok"])
            body = request_body([article(1, url if url.startswith("http://127") else "http://127.0.0.1/x")])
            with self.assertRaises(deep_read.DeepReadError) as caught:
                deep_read.generate_draft(
                    body,
                    4,
                    model="gemini-2.5-flash",
                    api_key="should-not-be-sent",
                    complete=boom,
                    skip_fetch=True,
                )
            self.assertIn("没有调用模型", str(caught.exception))

    def test_normalize_keeps_page_fields_and_candidate_metadata(self):
        selected = article(2, "https://example.com/Story-2/")
        parsed = deep_read.parse_request(request_body([selected]))
        fetches = [{"url": selected["url"], "ok": False, "status": 403, "error": "HTTP 403", "text": ""}]
        with self.assertRaises(deep_read.DeepReadError):
            deep_read.normalize([model_item(selected, url="https://evil.example/phish")], parsed, fetches)
        reads = deep_read.normalize(
            [model_item(selected, url="https://example.com/story-2", title="<script>坏</script>短标题", balcony_relevance="很高")],
            parsed,
            fetches,
        )
        self.assertEqual(list(reads[0]), list(deep_read.DEEP_READ_KEYS))
        self.assertEqual(reads[0]["url"], "https://example.com/Story-2/")
        self.assertEqual(reads[0]["source"], "pv magazine")
        self.assertEqual(reads[0]["balcony_relevance"], "中")
        self.assertNotIn("<script>", reads[0]["title"])
        self.assertEqual(len(reads[0]["facts"]), 3)
        self.assertIn("原文未能抓取", reads[0]["note"])

    def test_prompt_asks_not_to_invent_facts(self):
        parsed = deep_read.parse_request(request_body([article(1)]))
        fetches = [{"ok": True, "text": "原文说容量是 5 kWh。", "error": "", "status": 200}]
        prompt = deep_read.build_prompt(parsed, fetches)
        self.assertEqual(
            deep_read.READING_PROMPT,
            "请对以下新闻逐篇阅读原文全文，核对数据和口径，再分析其对家庭光伏与储能的影响、适用边界及待核实问题。不要只复述候选摘要。",
        )
        self.assertIn(deep_read.READING_PROMPT, deep_read.SYSTEM_PROMPT)
        self.assertIn("不要编造", deep_read.SYSTEM_PROMPT)
        self.assertIn("https://example.com/story-1", prompt)
        self.assertIn("原文说容量是 5 kWh。", prompt)

    def test_gemini_error_redacts_the_key_and_keeps_it_out_of_the_url(self):
        secret = "test-gemini-secret-value"

        def opener(request, timeout=0):
            self.assertNotIn(secret, request.full_url)
            header = request.get_header("X-goog-api-key")
            self.assertEqual(header, secret)
            raise urllib.error.HTTPError(
                request.full_url,
                400,
                "bad",
                Message(),
                io.BytesIO(f"rejected key {secret}".encode()),
            )

        with self.assertRaises(deep_read.DeepReadError) as caught:
            deep_read.call_gemini("请写精读", model="gemini-2.5-flash", api_key=secret, opener=opener)
        self.assertNotIn(secret, str(caught.exception))
        leaked = ("AI" + "za") + "SY-test-secret-value"
        self.assertNotIn(leaked, deep_read.redact("error " + leaked, ""))

    def test_missing_key_does_not_touch_the_network(self):
        def opener(*_args, **_kwargs):
            raise AssertionError("network")

        with self.assertRaises(deep_read.DeepReadError) as caught:
            deep_read.call_gemini("x", model="gemini-2.5-flash", api_key="", opener=opener)
        self.assertIn("GEMINI_API_KEY", str(caught.exception))
        with self.assertRaises(deep_read.DeepReadError):
            deep_read.call_gemini("x", model="../gemini", api_key="k", opener=opener)

    def test_html_extractor_skips_scripts(self):
        text = deep_read.extract_text(
            "<html><style>p{}</style><script>secret()</script><article><h1>标题</h1><p>Hello <b>world</b></p></article></html>"
        )
        self.assertIn("标题", text)
        self.assertIn("Hello world", text)
        self.assertNotIn("secret", text)
        self.assertNotIn("p{}", text)

    def test_publish_upsert_preserves_candidate_short_and_other_weeks(self):
        existing = json.loads((ROOT / "data" / "condensed-2026-12-14.json").read_text(encoding="utf-8"))
        for read in existing["deep_reads"]:
            self.assertTrue(set(deep_read.DEEP_READ_KEYS).issubset(read))
        selected = article(9, "https://example.com/new-story")
        parsed = deep_read.parse_request(request_body([selected], "2026-12-14"))
        fetches = [{"ok": True, "status": 200, "error": "", "text": "正文"}]
        draft = deep_read.make_draft(
            parsed,
            deep_read.normalize([model_item(selected)], parsed, fetches),
            fetches,
            9,
            "gemini-2.5-flash",
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "data").mkdir()
            original = root / "data" / "condensed-2026-12-14.json"
            original.write_text(json.dumps(existing, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            kept_archive = root / "data" / "archive" / "2026-12-14.json"
            kept_archive.parent.mkdir()
            kept_archive.write_text("{}\n", encoding="utf-8")
            draft_path = root / "draft.json"
            draft_path.write_text(json.dumps(draft, ensure_ascii=False), encoding="utf-8")
            result = root / "result.txt"
            code = deep_read.main(
                ["publish", "--draft", str(draft_path), "--repo-root", str(root), "--result-out", str(result)]
            )
            self.assertEqual(code, 0)
            self.assertEqual(result.read_text(encoding="utf-8").strip(), "data/condensed-2026-12-14.json")
            published = json.loads(original.read_text(encoding="utf-8"))
            self.assertEqual(published["candidate_short"], existing["candidate_short"])
            self.assertEqual(published["report_date"], "2026-12-14")
            urls = [deep_read.norm_url(item["url"]) for item in published["deep_reads"]]
            self.assertIn(deep_read.norm_url(selected["url"]), urls)
            self.assertIn(deep_read.norm_url(existing["deep_reads"][0]["url"]), urls)
            self.assertEqual(kept_archive.read_text(encoding="utf-8"), "{}\n")
            self.assertFalse((root / "data" / "condensed-2026-12-21.json").exists())

    def test_publish_comment_is_exact_and_failure_redacts(self):
        self.assertTrue(deep_read.is_publish_comment("\n/publish\n"))
        self.assertFalse(deep_read.is_publish_comment("/publish please"))
        os.environ["GEMINI_API_KEY"] = "super-secret-key-value"
        try:
            text = deep_read.failure_comment("boom super-secret-key-value", os.environ["GEMINI_API_KEY"])
        finally:
            del os.environ["GEMINI_API_KEY"]
        self.assertNotIn("super-secret-key-value", text)

    def test_cli_generate_with_fixture_writes_a_draft(self):
        selected = article(3)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            body = root / "body.md"
            fixture = root / "fixture.json"
            out = root / "draft.json"
            body.write_text(request_body([selected]), encoding="utf-8")
            fixture.write_text(json.dumps({"items": [model_item(selected)]}), encoding="utf-8")
            env = os.environ.copy()
            env["GEMINI_API_KEY"] = "must-not-be-required"
            completed = subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "scripts" / "deep_read.py"),
                    "generate",
                    "--body-file",
                    str(body),
                    "--issue-number",
                    "12",
                    "--fixture-response",
                    str(fixture),
                    "--skip-fetch",
                    "--out",
                    str(out),
                ],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            draft = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(draft["status"], "draft")
            self.assertEqual(draft["source_issue"], 12)
            self.assertEqual(draft["deep_reads"][0]["url"], selected["url"])
            self.assertNotIn("must-not-be-required", out.read_text(encoding="utf-8"))

    def test_public_page_and_workflow_do_not_carry_a_key(self):
        page = "\n".join(
            (ROOT / name).read_text(encoding="utf-8")
            for name in ("index.html", "review.js", "styles.css")
        )
        self.assertIsNone(__import__("re").search(r"AIza[0-9A-Za-z_\-]{10,}", page))
        self.assertNotIn("generativelanguage.googleapis.com", page)
        self.assertNotIn('type="password"', page)
        self.assertNotIn("<input", (ROOT / "index.html").read_text(encoding="utf-8"))
        self.assertNotIn("issues/new?template=deep-read.yml", page)
        self.assertNotIn("navigator.clipboard", page)
        self.assertNotIn("window.open", page)
        self.assertIn("请对以下新闻逐篇阅读原文全文", page)
        self.assertIn("deep-read-endpoint.json", page)
        self.assertIn(".deep-card {", (ROOT / "styles.css").read_text(encoding="utf-8"))
        for name in ("conclusion", "balcony", "facts", "note", "balcony_relevance"):
            self.assertIn(name, (ROOT / "review.js").read_text(encoding="utf-8"))
        workflow = (ROOT / ".github" / "workflows" / "deep-read.yml").read_text(encoding="utf-8")
        script = (ROOT / "scripts" / "run_deep_read_job.sh").read_text(encoding="utf-8")
        self.assertIn("secrets.GEMINI_API_KEY", workflow)
        self.assertNotIn("AIza", workflow + script)
        self.assertNotIn("set -x", script)
        self.assertNotIn("printenv", script)
        subprocess.run(["bash", "-n", str(ROOT / "scripts" / "run_deep_read_job.sh")], check=True)


if __name__ == "__main__":
    unittest.main()
