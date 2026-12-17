#!/usr/bin/env python3
"""Generate a deep-read draft with Gemini and publish it only on request.

The public page never sees the API key. The page posts the selection to the
Cloudflare Worker. This module remains the GitHub Actions path: it can still
read an issue body, but it does not replace published cards on its own.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import socket
import sys
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
from ipaddress import ip_address
from pathlib import Path
from urllib.parse import urljoin, urlparse
from datetime import datetime, timezone

MAX_ITEMS = 15
MAX_ARTICLE_CHARS = 8000
MAX_RESPONSE_BYTES = 1_000_000
REDIRECTS = {301, 302, 303, 307, 308}
DEEP_READ_KEYS = (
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
)
USER_AGENT = (
    "Mozilla/5.0 (compatible; BalconyEnergyDeepRead/1.0; "
    "+https://github.com/wenxuanguo-jpg/balcony-energy-weekly-review)"
)
DEFAULT_MODEL = "gemini-2.5-flash"
GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
BLOCKED_HOSTS = {"localhost", "metadata.google.internal", "metadata.google"}

READING_PROMPT = "请对以下新闻逐篇阅读原文全文，核对数据和口径，再分析其对家庭光伏与储能的影响、适用边界及待核实问题。不要只复述候选摘要。"
SYSTEM_PROMPT = """你在填写已经上线的「本周精读」卡片。不要改版式和字段，只填文字。
""" + READING_PROMPT + """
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
按输入顺序返回，url 原样带回，不要调换篇目。"""


class DeepReadError(Exception):
    pass


class _TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in {"script", "style", "noscript", "svg", "iframe"}:
            self.skip += 1

    def handle_endtag(self, tag):
        if tag in {"script", "style", "noscript", "svg", "iframe"} and self.skip:
            self.skip -= 1
        if tag in {"p", "div", "br", "li", "h1", "h2", "h3", "h4", "tr", "section", "article"}:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self.skip:
            self.parts.append(data)


class _StopRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def clean_text(value, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    text = re.sub(r"<[^>]*>", "", value)
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) > limit:
        text = text[: limit].rstrip()
    return text


def norm_url(value: str) -> str:
    href = safe_http_url(value)
    if not href:
        return ""
    return href.rstrip("/").lower()


def safe_http_url(value: str) -> str:
    if not isinstance(value, str):
        return ""
    raw = value.strip()
    if not raw or len(raw) > 2000:
        return ""
    parsed = urlparse(raw)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return ""
    if parsed.username or parsed.password:
        return ""
    return parsed._replace(fragment="").geturl()


def public_url_problem(value: str) -> str:
    """Return an empty string when the URL is a public http(s) page."""
    href = safe_http_url(value)
    if not href:
        return "链接不是公开网页"
    host = urlparse(href).hostname.lower().rstrip(".")
    if host in BLOCKED_HOSTS or host.endswith(".local") or host.endswith(".internal"):
        return "链接不是公开网页"
    try:
        literal = ip_address(host)
    except ValueError:
        literal = None
    if literal is not None:
        return "" if _public_ip(literal) else "链接不是公开网页"
    previous = socket.getdefaulttimeout()
    socket.setdefaulttimeout(10)
    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror:
        return "暂时无法解析这个链接"
    finally:
        socket.setdefaulttimeout(previous)
    addresses = []
    for info in infos:
        try:
            addresses.append(ip_address(info[4][0]))
        except ValueError:
            return "链接不是公开网页"
    if not addresses or not all(_public_ip(ip) for ip in addresses):
        return "链接不是公开网页"
    return ""


def is_public_http_url(value: str) -> bool:
    return public_url_problem(value) == ""


def _public_ip(ip) -> bool:
    return not (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_reserved
        or ip.is_multicast
        or ip.is_unspecified
    )


def extract_text(html: str) -> str:
    parser = _TextExtractor()
    parser.feed(html)
    parser.close()
    return re.sub(r"\s+", " ", " ".join(parser.parts)).strip()


def parse_request(text: str) -> dict:
    if not isinstance(text, str) or not text.strip():
        raise DeepReadError("issue 里没有精选内容。")
    if len(text) > 200_000:
        raise DeepReadError("精选内容太长。")
    payload = _extract_payload(text)
    report_date = payload.get("report_date")
    if not isinstance(report_date, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", report_date):
        raise DeepReadError("周报日期需要是 YYYY-MM-DD。")
    selected = payload.get("selected_for_deep_reading")
    if not isinstance(selected, list) or not selected:
        raise DeepReadError("没有勾选任何新闻。")
    if len(selected) > MAX_ITEMS:
        raise DeepReadError(f"一次最多 {MAX_ITEMS} 篇。")
    items = []
    seen_urls = set()
    seen_ids = set()
    for raw in selected:
        item = _parse_item(raw)
        if item["id"] in seen_ids or item["norm_url"] in seen_urls:
            continue
        seen_ids.add(item["id"])
        seen_urls.add(item["norm_url"])
        items.append(item)
    if not items:
        raise DeepReadError("没有可用的勾选新闻。")
    return {"report_date": report_date, "items": items}


def _extract_payload(text: str) -> dict:
    decoder = json.JSONDecoder()
    found = []
    for index, char in enumerate(text):
        if char != "{":
            continue
        try:
            obj, _ = decoder.raw_decode(text[index:])
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict) and isinstance(obj.get("selected_for_deep_reading"), list):
            found.append(obj)
    if not found:
        raise DeepReadError("没有找到精选 JSON。请粘贴页面复制的整段内容。")
    return found[-1]


def _parse_item(raw) -> dict:
    if not isinstance(raw, dict):
        raise DeepReadError("有一条勾选不是对象。")
    item_id = raw.get("id")
    if not isinstance(item_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", item_id):
        raise DeepReadError("有一条新闻缺少有效 id。")
    url = safe_http_url(raw.get("url", ""))
    if not url:
        raise DeepReadError(f"{item_id} 的原文链接不是公开网页。")
    title = clean_text(raw.get("title"), 500)
    if not title:
        raise DeepReadError(f"{item_id} 缺少标题。")
    return {
        "id": item_id,
        "title": title,
        "source": clean_text(raw.get("source"), 120),
        "published": clean_text(raw.get("published"), 80),
        "category": clean_text(raw.get("category"), 40),
        "region": clean_text(raw.get("region"), 40),
        "summary": clean_text(raw.get("summary"), 2000),
        "meaning": clean_text(raw.get("meaning"), 500),
        "url": url,
        "norm_url": norm_url(url),
    }


def fetch_article(url: str, opener=None) -> dict:
    problem = public_url_problem(url)
    if problem:
        return {"url": url, "ok": False, "status": 0, "error": problem, "text": ""}
    current = url
    open_fn = opener or _opener().open
    for _ in range(4):
        if public_url_problem(current):
            return {"url": url, "ok": False, "status": 0, "error": "重定向离开了公开网页", "text": ""}
        request = urllib.request.Request(
            current,
            headers={"User-Agent": USER_AGENT, "Accept": "text/html, text/plain;q=0.9"},
            method="GET",
        )
        try:
            with open_fn(request, timeout=15) as response:
                status = getattr(response, "status", response.getcode())
                ctype = response.headers.get("Content-Type", "")
                raw = response.read(MAX_RESPONSE_BYTES + 1)
        except urllib.error.HTTPError as exc:
            location = exc.headers.get("Location") if exc.headers else ""
            code = exc.code
            exc.close()
            if code in REDIRECTS and location:
                current = urljoin(current, location)
                continue
            return {"url": url, "ok": False, "status": code, "error": f"HTTP {code}", "text": ""}
        except Exception:
            return {"url": url, "ok": False, "status": 0, "error": "抓取失败", "text": ""}
        if not _text_content_type(ctype) or b"\x00" in raw[:512]:
            return {"url": url, "ok": False, "status": status, "error": "不是网页正文", "text": ""}
        charset = "utf-8"
        match = re.search(r"charset=([A-Za-z0-9._-]+)", ctype, re.I)
        if match:
            charset = match.group(1)
        html = raw[:MAX_RESPONSE_BYTES].decode(charset, errors="replace")
        text = extract_text(html)[:MAX_ARTICLE_CHARS]
        if len(text) < 40:
            return {"url": url, "ok": False, "status": status, "error": "正文太短", "text": ""}
        return {"url": url, "ok": True, "status": status, "error": "", "text": text}
    return {"url": url, "ok": False, "status": 0, "error": "重定向次数过多", "text": ""}


def _text_content_type(value: str) -> bool:
    ctype = (value or "").split(";")[0].strip().lower()
    if not ctype:
        return True
    return ctype in {
        "text/html",
        "text/plain",
        "application/xhtml+xml",
        "application/xml",
        "text/xml",
    }


def _opener():
    return urllib.request.build_opener(_StopRedirect)


def fetch_all(items: list[dict], fetch=fetch_article) -> list[dict]:
    if not items:
        return []
    workers = min(4, len(items))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(lambda item: fetch(item["url"]), items))


def build_prompt(request: dict, fetches: list[dict]) -> str:
    blocks = []
    for item, fetched in zip(request["items"], fetches):
        if fetched.get("ok") and fetched.get("text"):
            body = fetched["text"]
            fetched_note = "原文摘录"
        else:
            body = "（原文未能抓取：" + (fetched.get("error") or "未知原因") + "）"
            fetched_note = "原文未抓到"
        blocks.append(
            "\n".join(
                [
                    f"<<<ARTICLE {item['id']}>>>",
                    f"状态：{fetched_note}",
                    f"url: {item['url']}",
                    f"标题: {item['title']}",
                    f"来源: {item['source']}",
                    f"日期: {item['published']}",
                    f"分类: {item['category']}",
                    f"地区: {item['region']}",
                    f"候选摘要: {item['summary']}",
                    f"看点: {item['meaning']}",
                    body,
                    "<<<END ARTICLE>>>",
                ]
            )
        )
    return "周报日期：" + request["report_date"] + "\n\n" + "\n\n".join(blocks)


def validate_model_name(model: str) -> str:
    name = (model or "").strip() or DEFAULT_MODEL
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,80}", name):
        raise DeepReadError("GEMINI_MODEL 不是合法的模型名。")
    return name


def call_gemini(prompt: str, model: str, api_key: str, opener=None) -> dict:
    secret = api_key or ""
    if not secret.strip():
        raise DeepReadError(
            "GEMINI_API_KEY 还没有配在仓库的 Actions secret 里。"
            "打开 GitHub 仓库 Settings → Secrets and variables → Actions → Secrets，"
            "新建 GEMINI_API_KEY 并粘贴 Gemini API 密钥。不要把密钥写进 issue 或页面。"
        )
    model_name = validate_model_name(model)
    payload = {
        "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT}]},
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {
            "temperature": 0.2,
            "maxOutputTokens": 8192,
            "responseMimeType": "application/json",
            "responseSchema": {
                "type": "OBJECT",
                "properties": {
                    "items": {
                        "type": "ARRAY",
                        "items": {
                            "type": "OBJECT",
                            "properties": {
                                "url": {"type": "STRING"},
                                "title": {"type": "STRING"},
                                "balcony_relevance": {"type": "STRING", "enum": ["高", "中", "低"]},
                                "conclusion": {"type": "STRING"},
                                "balcony_link": {"type": "STRING"},
                                "facts": {"type": "ARRAY", "items": {"type": "STRING"}},
                                "note": {"type": "STRING"},
                            },
                            "required": [
                                "url",
                                "title",
                                "balcony_relevance",
                                "conclusion",
                                "balcony_link",
                                "facts",
                                "note",
                            ],
                        },
                    }
                },
                "required": ["items"],
            },
        },
    }
    request = urllib.request.Request(
        GEMINI_ENDPOINT.format(model=model_name),
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "x-goog-api-key": secret},
        method="POST",
    )
    if secret and secret in request.full_url:
        raise DeepReadError("拒绝把密钥放进请求地址。")
    open_fn = opener or urllib.request.urlopen
    try:
        with open_fn(request, timeout=180) as response:
            raw = response.read(2_000_000)
    except urllib.error.HTTPError as exc:
        detail = exc.read(500).decode("utf-8", errors="replace")
        exc.close()
        message = redact(f"Gemini 请求失败：HTTP {exc.code} {detail}", secret)
        raise DeepReadError(message) from None
    except DeepReadError:
        raise
    except Exception:
        raise DeepReadError("Gemini 请求没有完成。没有写入草稿。") from None
    try:
        data = json.loads(raw.decode("utf-8"))
        text = data["candidates"][0]["content"]["parts"][0]["text"]
    except (KeyError, IndexError, TypeError, json.JSONDecodeError):
        raise DeepReadError("Gemini 没有返回可解析的正文。没有写入草稿。") from None
    return {"items": parse_model_items(text)}


def parse_model_items(text: str) -> list:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    try:
        data = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        raise DeepReadError("模型返回的不是完整 JSON。没有写入草稿。") from exc
    if isinstance(data, list):
        return data
    if isinstance(data, dict) and isinstance(data.get("items"), list):
        return data["items"]
    raise DeepReadError("模型返回里没有 items。没有写入草稿。")


def normalize(model_items: list, request: dict, fetches: list[dict]) -> list[dict]:
    by_url = {}
    for raw in model_items:
        if not isinstance(raw, dict):
            continue
        key = norm_url(str(raw.get("url", "")))
        if key and key not in by_url:
            by_url[key] = raw
    missing = [item["title"] for item in request["items"] if item["norm_url"] not in by_url]
    if missing:
        preview = "、".join(missing[:5])
        raise DeepReadError(f"模型没有按原文链接返回全部篇目：{preview}")
    reads = []
    for item, fetched in zip(request["items"], fetches):
        raw = by_url[item["norm_url"]]
        note = clean_text(raw.get("note"), 220)
        if not fetched.get("ok") and "原文未能抓取" not in note:
            prefix = "原文未能抓取，以下仅依据候选摘要。"
            note = (prefix + note)[:220]
        relevance = raw.get("balcony_relevance")
        if relevance not in {"高", "中", "低"}:
            relevance = "中"
        facts = []
        if isinstance(raw.get("facts"), list):
            for fact in raw["facts"]:
                cleaned = clean_text(fact, 180)
                if cleaned:
                    facts.append(cleaned)
                if len(facts) == 3:
                    break
        reads.append(
            {
                "id": "deep-" + item["id"],
                "title": clean_text(raw.get("title"), 80) or item["title"][:80],
                "original_title": item["title"][:500],
                "source": item["source"],
                "published": item["published"],
                "region": item["region"],
                "category": item["category"],
                "url": item["url"],
                "balcony_relevance": relevance,
                "conclusion": clean_text(raw.get("conclusion"), 220),
                "balcony_link": clean_text(raw.get("balcony_link"), 220),
                "facts": facts,
                "note": note,
            }
        )
    for read in reads:
        if set(read) != set(DEEP_READ_KEYS):
            raise DeepReadError("精读字段和页面不一致。没有写入草稿。")
    return reads


def make_draft(request: dict, reads: list[dict], fetches: list[dict], issue_number: int, model: str) -> dict:
    return {
        "status": "draft",
        "report_date": request["report_date"],
        "source_issue": issue_number,
        "model": model,
        "generated_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
        "fetch_notes": [
            {
                "id": item["id"],
                "ok": bool(fetched.get("ok")),
                "status": int(fetched.get("status") or 0),
                "error": clean_text(fetched.get("error"), 80),
            }
            for item, fetched in zip(request["items"], fetches)
        ],
        "deep_reads": reads,
    }


def generate_draft(
    body: str,
    issue_number: int,
    *,
    model: str,
    api_key: str,
    fetch=fetch_article,
    complete=None,
    skip_fetch: bool = False,
    public_check=public_url_problem,
) -> dict:
    request = parse_request(body)
    for item in request["items"]:
        problem = public_check(item["url"])
        if problem:
            raise DeepReadError(f"{item['title']}：{problem}。没有调用模型。")
    if skip_fetch:
        fetches = [
            {"url": item["url"], "ok": False, "status": 0, "error": "未抓取", "text": ""}
            for item in request["items"]
        ]
    else:
        fetches = fetch_all(request["items"], fetch)
    if complete is None:
        result = call_gemini(build_prompt(request, fetches), model, api_key)
        model_items = result["items"]
    else:
        model_items = complete(request, fetches)
    reads = normalize(model_items, request, fetches)
    return make_draft(request, reads, fetches, issue_number, validate_model_name(model))


def load_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise DeepReadError(f"无法读取 {path.name}") from exc
    if not isinstance(data, dict):
        raise DeepReadError(f"{path.name} 不是 JSON 对象。")
    return data


def assert_draft(data: dict, issue_number: int) -> None:
    if data.get("status") != "draft":
        raise DeepReadError("这不是待确认草稿。")
    if data.get("source_issue") != issue_number:
        raise DeepReadError("草稿和 issue 编号不一致。")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(data.get("report_date", ""))):
        raise DeepReadError("草稿缺少周报日期。")
    reads = data.get("deep_reads")
    if not isinstance(reads, list) or not reads or len(reads) > MAX_ITEMS:
        raise DeepReadError("草稿篇数不在允许范围内。")
    for read in reads:
        if not isinstance(read, dict) or set(read) != set(DEEP_READ_KEYS):
            raise DeepReadError("草稿字段和页面精读不一致。")
        if not safe_http_url(read.get("url", "")):
            raise DeepReadError("草稿里有一条不是公开链接。")


def merge_deep_reads(existing: list, incoming: list) -> tuple[list, dict]:
    incoming_by_url = {}
    for read in incoming:
        incoming_by_url[norm_url(read["url"])] = read
    merged = []
    replaced = []
    kept = []
    used = set()
    for read in existing:
        if not isinstance(read, dict):
            continue
        key = norm_url(str(read.get("url", "")))
        if key and key in incoming_by_url:
            if key not in used:
                merged.append(incoming_by_url[key])
                replaced.append(incoming_by_url[key]["title"])
                used.add(key)
        else:
            merged.append(read)
            kept.append(clean_text(read.get("title"), 80) or "未命名")
    added = []
    for read in incoming:
        key = norm_url(read["url"])
        if key not in used:
            merged.append(read)
            added.append(read["title"])
    return merged, {"added": added, "replaced": replaced, "kept": kept}


def publish_document(draft: dict, existing: dict | None) -> tuple[dict, dict]:
    assert_draft(draft, int(draft["source_issue"]))
    report_date = draft["report_date"]
    if existing is not None:
        if existing.get("report_date") not in {None, report_date}:
            raise DeepReadError("草稿日期和已有精读文件的日期不一致。没有改文件。")
        current = existing.get("deep_reads")
        if current is None:
            current = []
        if not isinstance(current, list):
            raise DeepReadError("已有精读文件的 deep_reads 无法合并。")
        document = dict(existing)
    else:
        current = []
        document = {
            "report_date": report_date,
            "note": "精读由确认后的草稿写入。",
        }
    merged, summary = merge_deep_reads(current, draft["deep_reads"])
    summary["report_date"] = report_date
    document["report_date"] = report_date
    document["deep_reads"] = merged
    if "candidate_short" in (existing or {}):
        document["candidate_short"] = existing["candidate_short"]
    return document, summary


def condensed_output_path(root: Path, report_date: str) -> Path:
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", report_date):
        raise DeepReadError("周报日期不合法。")
    data_dir = (root / "data").resolve()
    path = (data_dir / f"condensed-{report_date}.json").resolve()
    if path.parent != data_dir:
        raise DeepReadError("拒绝写出精读文件。")
    return path


def reads_equal(left: list, right: list) -> bool:
    return json.dumps(left, ensure_ascii=False, sort_keys=True) == json.dumps(
        right, ensure_ascii=False, sort_keys=True
    )


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def dump_json(data: dict) -> str:
    return json.dumps(data, ensure_ascii=False, indent=2) + "\n"


def redact(text: str, secret: str) -> str:
    cleaned = text or ""
    if secret:
        cleaned = cleaned.replace(secret, "[redacted]")
    cleaned = re.sub(r"AIza[0-9A-Za-z_\-]{10,}", "[redacted]", cleaned)
    return cleaned[:500]


def titles_block(reads: list[dict]) -> str:
    lines = []
    for index, read in enumerate(reads, start=1):
        lines.append(f"{index}. {read['title']} · 阳台关联 {read['balcony_relevance']}")
    return "\n".join(lines)


def fetch_summary(draft: dict) -> str:
    notes = draft.get("fetch_notes") or []
    ok = sum(1 for note in notes if note.get("ok"))
    failed = [note.get("id", "") for note in notes if not note.get("ok")]
    text = f"{ok}/{len(notes) or len(draft['deep_reads'])}"
    if failed:
        text += "。未抓到：" + "、".join(str(item) for item in failed)
    return text


def ready_comment(draft: dict, pr_url: str, preview_url: str) -> str:
    date = draft["report_date"]
    return "\n".join(
        [
            "草稿已经生成，还没有替换线上的「本周精读」。",
            "",
            f"- 用现有版式预览：{preview_url}",
            f"- 草稿 PR：{pr_url}",
            f"- 模型：{draft.get('model', '')}",
            f"- 周报日期：{date}",
            f"- 原文抓取：{fetch_summary(draft)}",
            "",
            titles_block(draft["deep_reads"]),
            "",
            "确认发布：在本 issue 只回复一行 `/publish`。",
            f"那会另开一个「发布精读」PR，只改 `data/condensed-{date}.json` 里的精读内容。合并那个 PR 之后，页面上的本周精读才会更新。",
            "合并「精读草稿」PR 不会替换已经发布的精读。",
            "样式和字段不变，变的只是文字。同一链接会替换旧精读；这次没写到的已发布篇目会保留。",
            "预览地址只在默认页面之外看草稿，不带 draft 参数的页面保持已发布内容。",
        ]
    )


def draft_pr_body(draft: dict, preview_url: str) -> str:
    return "\n".join(
        [
            f"这是 issue #{draft['source_issue']} 的待确认精读草稿，文件在 `data/drafts/issue-{draft['source_issue']}.json`。",
            "",
            "合并这个 PR 只会把草稿文件放进仓库，不会替换页面上已经发布的「本周精读」。",
            "",
            f"页面预览（不改变默认页面）：{preview_url}",
            "",
            f"模型：{draft.get('model', '')}",
            f"原文抓取：{fetch_summary(draft)}",
            "",
            titles_block(draft["deep_reads"]),
            "",
            "要发布：回到精读请求 issue，回复一行 `/publish`，再合并随后打开的「发布精读」PR。",
        ]
    )


def publish_comment(pr_url: str, summary: dict) -> str:
    def block(name, values):
        if not values:
            return f"{name}：无"
        return name + "：\n" + "\n".join(f"- {value}" for value in values)

    date = summary["report_date"]
    return "\n".join(
        [
            f"发布 PR：{pr_url}",
            "现在的网页还是旧内容。合并这个 PR 之后，该周「本周精读」才会更新。",
            "",
            f"周报日期：{date}",
            f"文件：`data/condensed-{date}.json`",
            block("新增", summary["added"]),
            block("按同一链接替换", summary["replaced"]),
            block("保留的已发布篇目", summary["kept"]),
            "",
            "候选列表、页面样式和字段结构都没有改。",
            "如果要手改文字，直接改这个 PR 里的 JSON 再合并；不要再发一次 /publish，否则会按草稿重新覆盖手改。",
        ]
    )


def failure_comment(reason: str, secret: str = "") -> str:
    safe = redact(reason, secret).strip() or "没有生成草稿。"
    hint = ""
    if "GEMINI_API_KEY" in reason:
        hint = (
            "\n\n密钥位置：仓库 Settings → Secrets and variables → Actions → Secrets，"
            "新建名为 GEMINI_API_KEY 的 secret。不要把密钥贴进 issue、页面或仓库文件。"
            "配好后在 Actions 里手动运行「精读草稿」，输入这个 issue 的编号。"
        )
    elif "Workflow permissions" in reason or "未能把草稿推送" in reason:
        hint = (
            "\n\n请到仓库 Settings → Actions → General → Workflow permissions，"
            "选择 Read and write permissions，然后重跑这个工作流。"
        )
    return "精读草稿没有写上页面。\n\n" + safe + hint


def is_publish_comment(text: str) -> bool:
    cleaned = (text or "").replace("\ufeff", "").strip()
    return cleaned == "/publish"


def _read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except OSError as exc:
        raise DeepReadError(f"无法读取 {path}") from exc


def command_generate(args) -> int:
    body = _read_text(Path(args.body_file))
    model = args.model or os.environ.get("GEMINI_MODEL") or DEFAULT_MODEL
    if args.fixture_response:
        fixture = load_json(Path(args.fixture_response))
        if not isinstance(fixture.get("items"), list):
            raise DeepReadError("fixture 缺少 items。")

        def complete(_request, _fetches):
            return fixture["items"]

        draft = generate_draft(
            body,
            args.issue_number,
            model=model,
            api_key="",
            complete=complete,
            skip_fetch=args.skip_fetch,
        )
    else:
        draft = generate_draft(
            body,
            args.issue_number,
            model=model,
            api_key=os.environ.get("GEMINI_API_KEY", ""),
            skip_fetch=args.skip_fetch,
        )
    assert_draft(draft, args.issue_number)
    write_json(Path(args.out), draft)
    return 0


def command_publish(args) -> int:
    draft = load_json(Path(args.draft))
    root = Path(args.repo_root).resolve()
    path = condensed_output_path(root, draft["report_date"])
    existing = load_json(path) if path.exists() else None
    document, summary = publish_document(draft, existing)
    unchanged = existing is not None and reads_equal(existing.get("deep_reads") or [], document["deep_reads"])
    result = "unchanged" if unchanged else str(path.relative_to(root))
    if not unchanged:
        if existing is not None and "candidate_short" in existing:
            if document.get("candidate_short") != existing["candidate_short"]:
                raise DeepReadError("拒绝改动候选短标题。")
        write_json(path, document)
    Path(args.result_out).write_text(result + "\n", encoding="utf-8")
    if args.comment_out and not unchanged:
        Path(args.comment_out).write_text(
            "\n".join(
                [
                    f"周报日期：{summary['report_date']}",
                    "新增：" + ("、".join(summary["added"]) or "无"),
                    "替换：" + ("、".join(summary["replaced"]) or "无"),
                    "保留：" + ("、".join(summary["kept"]) or "无"),
                ]
            )
            + "\n",
            encoding="utf-8",
        )
    return 0


def command_assert_draft(args) -> int:
    data = load_json(Path(args.draft))
    assert_draft(data, args.issue_number)
    return 0


def command_ready_comment(args) -> int:
    draft = load_json(Path(args.draft))
    Path(args.out).write_text(ready_comment(draft, args.pr, args.preview) + "\n", encoding="utf-8")
    return 0


def command_draft_pr_body(args) -> int:
    draft = load_json(Path(args.draft))
    Path(args.out).write_text(draft_pr_body(draft, args.preview) + "\n", encoding="utf-8")
    return 0


def command_publish_comment(args) -> int:
    summary = load_json(Path(args.summary))
    Path(args.out).write_text(publish_comment(args.pr, summary) + "\n", encoding="utf-8")
    return 0


def command_failure_comment(args) -> int:
    reason = _read_text(Path(args.reason_file))
    text = failure_comment(reason, os.environ.get("GEMINI_API_KEY", ""))
    Path(args.out).write_text(text + "\n", encoding="utf-8")
    return 0


def command_check_comment(args) -> int:
    if is_publish_comment(_read_text(Path(args.file))):
        return 0
    return 3


def command_summary(args) -> int:
    draft = load_json(Path(args.draft))
    root = Path(args.repo_root).resolve()
    path = condensed_output_path(root, draft["report_date"])
    existing = load_json(path) if path.exists() else None
    _document, summary = publish_document(draft, existing)
    write_json(Path(args.out), summary)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Generate and publish balcony-energy deep reads.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    generate = sub.add_parser("generate")
    generate.add_argument("--body-file", required=True)
    generate.add_argument("--issue-number", required=True, type=int)
    generate.add_argument("--out", required=True)
    generate.add_argument("--fixture-response")
    generate.add_argument("--skip-fetch", action="store_true")
    generate.add_argument("--model")
    generate.set_defaults(func=command_generate)

    publish = sub.add_parser("publish")
    publish.add_argument("--draft", required=True)
    publish.add_argument("--repo-root", required=True)
    publish.add_argument("--result-out", required=True)
    publish.add_argument("--comment-out")
    publish.set_defaults(func=command_publish)

    check = sub.add_parser("assert-draft")
    check.add_argument("--draft", required=True)
    check.add_argument("--issue-number", required=True, type=int)
    check.set_defaults(func=command_assert_draft)

    ready = sub.add_parser("ready-comment")
    ready.add_argument("--draft", required=True)
    ready.add_argument("--pr", required=True)
    ready.add_argument("--preview", required=True)
    ready.add_argument("--out", required=True)
    ready.set_defaults(func=command_ready_comment)

    body = sub.add_parser("draft-pr-body")
    body.add_argument("--draft", required=True)
    body.add_argument("--preview", required=True)
    body.add_argument("--out", required=True)
    body.set_defaults(func=command_draft_pr_body)

    published = sub.add_parser("publish-comment")
    published.add_argument("--summary", required=True)
    published.add_argument("--pr", required=True)
    published.add_argument("--out", required=True)
    published.set_defaults(func=command_publish_comment)

    failed = sub.add_parser("failure-comment")
    failed.add_argument("--reason-file", required=True)
    failed.add_argument("--out", required=True)
    failed.set_defaults(func=command_failure_comment)

    comment = sub.add_parser("check-comment")
    comment.add_argument("--file", required=True)
    comment.set_defaults(func=command_check_comment)

    summary = sub.add_parser("summary")
    summary.add_argument("--draft", required=True)
    summary.add_argument("--repo-root", required=True)
    summary.add_argument("--out", required=True)
    summary.set_defaults(func=command_summary)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except DeepReadError as exc:
        secret = os.environ.get("GEMINI_API_KEY", "")
        print(redact(str(exc), secret), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
