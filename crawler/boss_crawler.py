"""BOSS 直聘消息采集器（独立进程）。

设计目标：
- 与主应用解耦：只输出 JSON，不直接写应用状态。
- 合规低频：读取用户本地登录态可见信息，不绕过验证码，不自动投递/发送。
- 高可用：API 响应监听优先，DOM 文本兜底。

调用示例：
  conda run -n jobhub_crawler python crawler/boss_crawler.py --profile .jd-browser-profile --url https://www.zhipin.com/web/geek/chat --timeout 45
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode

from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
from playwright.sync_api import sync_playwright


BOSS_CHAT_URL = "https://www.zhipin.com/web/geek/chat"
BOSS_ROBOTS_URL = "https://www.zhipin.com/robots.txt"
BOSS_JOB_CITY = "100010000"
BOSS_URL_RE = re.compile(r"zhipin\.com/.+?(chat|message|friend|boss|geek|job|zpgeek|wapi)", re.I)

INTERESTING_KEYS = {
    "jobName", "jobTitle", "positionName", "position", "title", "role",
    "brandName", "companyName", "company", "employer", "bossName", "bossTitle",
    "name", "message", "content", "text", "summary", "status", "applyStatus",
}

NOISE_RE = re.compile(
    r"^(微信扫码分享|举报|分享|收藏|立即沟通|投递简历|申请职位|登录|注册|下载APP|扫码|首页|搜索|筛选|推荐|广告|隐私|协议|查看更多|展开|收起)$",
    re.I,
)

INVALID_MESSAGE_RE = re.compile(r"^(Success|成功|当前登录状态已失效|登录状态已失效|请先登录|未登录|请登录|请求成功)$", re.I)
JOB_LIST_KEYS = {"jobList", "jobs", "jobCards", "list", "items", "zpData"}


@dataclass
class RecruitingEvent:
    eventId: str = ""
    eventType: str = "message"
    platform: str = "boss"
    source: str = "python_crawler"
    company: str = ""
    role: str = ""
    contactName: str = ""
    messageBody: str = ""
    sourceUrl: str = ""
    capturedAt: str = ""
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass
class CrawlerResult:
    ok: bool
    events: list[RecruitingEvent]
    errors: list[str]
    meta: dict[str, Any]


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())


def millis_to_iso(value: Any) -> str:
    try:
        timestamp = int(value)
        if timestamp <= 0:
            return now_iso()
        return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(timestamp / 1000))
    except Exception:
        return now_iso()


def stable_event_id(event: "RecruitingEvent") -> str:
    raw = "|".join([
        event.platform,
        event.company,
        event.role,
        event.contactName,
        event.sourceUrl,
        event.messageBody[:240],
    ])
    return "boss_py_" + hashlib.sha1(raw.encode("utf-8", errors="ignore")).hexdigest()[:20]


def clean_text(value: Any) -> str:
    if value is None:
        return ""
    return re.sub(r"\s+", " ", str(value)).strip()


def boss_job_detail_url_from_item(item: dict[str, Any]) -> str:
    direct_url = first_nested_text(
        item,
        {
            "jobUrl", "jobURL", "url", "href", "link", "detailUrl", "jobDetailUrl",
            "encryptJobUrl", "positionUrl"
        },
    )
    if direct_url:
        if direct_url.startswith("/"):
            direct_url = "https://www.zhipin.com" + direct_url
        if re.search(r"zhipin\.com/job_detail/[^/\s]+\.html", direct_url, re.I):
            return direct_url

    encrypt_job_id = first_nested_text(
        item,
        {"encryptJobId", "encryptJobID", "encryptJobIdStr", "jobEncryptId", "encryptJobIdForPosition"}
    )
    if not encrypt_job_id:
        return ""

    query: dict[str, str] = {}
    security_id = first_nested_text(item, {"securityId", "securityID", "security_id"})
    lid = first_nested_text(item, {"lid", "zpLid"})
    if security_id:
        query["securityId"] = security_id
    if lid:
        query["lid"] = lid
    suffix = f"?{urlencode(query)}" if query else ""
    return f"https://www.zhipin.com/job_detail/{quote(encrypt_job_id)}.html{suffix}"


def first_nested_text(value: Any, keys: set[str], depth: int = 0) -> str:
    if depth > 5 or value is None:
        return ""
    if isinstance(value, dict):
        for key in keys:
            if key in value:
                found = clean_text(value.get(key))
                if found:
                    return found
        for child in value.values():
            if isinstance(child, (dict, list)):
                found = first_nested_text(child, keys, depth + 1)
                if found:
                    return found
    if isinstance(value, list):
        for child in value[:40]:
            found = first_nested_text(child, keys, depth + 1)
            if found:
                return found
    return ""


def flatten_json(value: Any, path: str = "", limit: int = 160) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []

    def walk(node: Any, current_path: str) -> None:
        if len(out) >= limit or node is None:
            return
        if isinstance(node, dict):
            for key, child in node.items():
                walk(child, f"{current_path}.{key}" if current_path else str(key))
            return
        if isinstance(node, list):
            for item in node[:40]:
                walk(item, current_path)
            return
        if isinstance(node, (str, int, float, bool)):
            text = clean_text(node)
            if not text or len(text) > 300:
                return
            key = current_path.split(".")[-1]
            interesting = key in INTERESTING_KEYS or re.search(r"岗位|职位|公司|面试|笔试|测评|投递|简历|HR|招聘", text)
            if interesting:
                out.append((key, text))

    walk(value, path)
    return out


def event_from_pairs(pairs: list[tuple[str, str]], url: str, raw: Any) -> RecruitingEvent | None:
    data: dict[str, list[str]] = {}
    for key, value in pairs:
        data.setdefault(key, []).append(value)

    def first(*keys: str) -> str:
        for key in keys:
            for value in data.get(key, []):
                if value:
                    return value
        return ""

    company = first("brandName", "companyName", "company", "employer")
    role = first("jobName", "jobTitle", "positionName", "position", "role", "title")
    contact = first("bossName", "recruiterName", "hrName", "contactName", "name")
    messages = []
    for key in ("message", "content", "text", "summary", "status", "applyStatus"):
        messages.extend(data.get(key, []))
    message_body = "\n".join(dict.fromkeys(messages)).strip()

    # 如果 API 没有明确 message，也保留结构化字段，交给 Node/AI 进一步解析。
    if not message_body:
        message_body = "\n".join(f"{key}：{value}" for key, value in pairs[:40])

    if not (company or role or message_body):
        return None
    if not (company or role or contact) and INVALID_MESSAGE_RE.search(message_body.strip()):
        return None
    if not re.search(r"岗位|职位|公司|面试|笔试|测评|投递|简历|HR|招聘|沟通|邀约|不合适|录用|offer", message_body + company + role + contact, re.I):
        return None

    return RecruitingEvent(
        company=company,
        role=role,
        contactName=contact,
        messageBody=message_body,
        sourceUrl=url,
        capturedAt=now_iso(),
        raw={"strategy": "api_pairs", "pairCount": len(pairs), "rawType": type(raw).__name__},
    )


def events_from_api_payload(payload: Any, url: str) -> list[RecruitingEvent]:
    chat_events = events_from_chat_payload(payload, url)
    if chat_events:
        return chat_events

    events: list[RecruitingEvent] = []

    # 既支持整体提取，也支持常见 list 节点逐条提取。
    candidates: list[Any] = [payload]
    if isinstance(payload, dict):
        for key in ("data", "zpData", "list", "items", "rows", "jobList", "messages", "result"):
            node = payload.get(key)
            if isinstance(node, list):
                candidates.extend(node[:50])
            elif isinstance(node, dict):
                for child_key in ("list", "items", "rows", "jobList", "messages"):
                    child = node.get(child_key)
                    if isinstance(child, list):
                        candidates.extend(child[:50])

    seen = set()
    for item in candidates:
        pairs = flatten_json(item)
        event = event_from_pairs(pairs, url, item)
        if not event:
            continue
        key = (event.company, event.role, event.contactName, event.messageBody[:80])
        if key in seen:
            continue
        seen.add(key)
        events.append(event)
    return events


def iter_chat_items(payload: Any) -> list[dict[str, Any]]:
    """从 BOSS 沟通/联系人接口响应中递归找聊天条目。"""
    items: list[dict[str, Any]] = []

    def looks_like_chat_item(node: dict[str, Any]) -> bool:
        has_identity = bool(node.get("brandName") or node.get("name") or node.get("title"))
        has_message = bool(node.get("lastMsg") or node.get("lastMessageInfo"))
        has_chat_marker = any(key in node for key in ("chatStatus", "unreadMsgCount", "lastTS", "encryptBossId", "encryptJobId"))
        return has_identity and (has_message or has_chat_marker)

    def walk(node: Any) -> None:
        if len(items) >= 200 or node is None:
            return
        if isinstance(node, list):
            for child in node[:120]:
                walk(child)
            return
        if isinstance(node, dict):
            if looks_like_chat_item(node):
                items.append(node)
                return
            for child in node.values():
                if isinstance(child, (dict, list)):
                    walk(child)

    walk(payload)
    return items


def events_from_chat_payload(payload: Any, url: str) -> list[RecruitingEvent]:
    events: list[RecruitingEvent] = []
    for item in iter_chat_items(payload):
        last_message_info = item.get("lastMessageInfo") if isinstance(item.get("lastMessageInfo"), dict) else {}
        company = clean_text(item.get("brandName") or item.get("companyName") or item.get("company"))
        role = clean_text(item.get("title") or item.get("jobName") or item.get("positionName"))
        contact = clean_text(item.get("name") or item.get("bossName") or item.get("recruiterName"))
        message = clean_text(item.get("lastMsg") or last_message_info.get("showText") or last_message_info.get("text"))
        detail_url = boss_job_detail_url_from_item(item)
        if not (company or role or contact or message):
            continue
        if INVALID_MESSAGE_RE.search(message):
            continue

        body_lines = [
            f"公司：{company}" if company else "",
            f"岗位：{role}" if role else "",
            f"岗位链接：{detail_url}" if detail_url else "",
            f"联系人：{contact}" if contact else "",
            f"最近消息：{message}" if message else "",
            f"未读数：{clean_text(item.get('unreadMsgCount'))}" if item.get("unreadMsgCount") not in (None, "") else "",
        ]
        captured_at = millis_to_iso(item.get("lastTS") or last_message_info.get("msgTime"))
        events.append(RecruitingEvent(
            eventType="message",
            company=company,
            role=role,
            contactName=contact,
            messageBody="\n".join(line for line in body_lines if line),
            sourceUrl=detail_url or url,
            capturedAt=captured_at,
            raw={"strategy": "boss_chat_list", "fieldCount": len(item), "hasJobDetailUrl": bool(detail_url)},
        ))
    return events


def iter_job_items(payload: Any) -> list[dict[str, Any]]:
    """从 BOSS 搜索接口响应中递归找职位条目。"""
    items: list[dict[str, Any]] = []

    def walk(node: Any) -> None:
        if len(items) >= 200 or node is None:
            return
        if isinstance(node, list):
            for child in node[:100]:
                if isinstance(child, dict) and (child.get("jobName") or child.get("brandName") or child.get("salaryDesc")):
                    items.append(child)
                else:
                    walk(child)
            return
        if isinstance(node, dict):
            if node.get("jobName") or node.get("brandName") or node.get("salaryDesc"):
                items.append(node)
                return
            for key, child in node.items():
                if key in JOB_LIST_KEYS or isinstance(child, (dict, list)):
                    walk(child)

    walk(payload)
    return items


def events_from_job_payload(payload: Any, url: str) -> list[RecruitingEvent]:
    events: list[RecruitingEvent] = []
    for job in iter_job_items(payload):
        company = clean_text(job.get("brandName") or job.get("companyName") or job.get("company"))
        role = clean_text(job.get("jobName") or job.get("jobTitle") or job.get("positionName") or job.get("title"))
        contact = clean_text(job.get("bossName") or job.get("recruiterName") or job.get("hrName"))
        location = "-".join(part for part in [
            clean_text(job.get("cityName")),
            clean_text(job.get("areaDistrict")),
            clean_text(job.get("businessDistrict")),
        ] if part)
        labels = ", ".join(clean_text(item) for item in (job.get("jobLabels") or []) if clean_text(item))
        skills = ", ".join(clean_text(item) for item in (job.get("skills") or []) if clean_text(item))
        welfare = ", ".join(clean_text(item) for item in (job.get("welfareList") or []) if clean_text(item))
        detail_url = clean_text(job.get("jobUrl") or job.get("url") or "")
        if detail_url.startswith("/"):
            detail_url = "https://www.zhipin.com" + detail_url
        source_url = detail_url or url

        lines = [
            f"岗位名称：{role}" if role else "",
            f"公司名称：{company}" if company else "",
            f"薪资范围：{clean_text(job.get('salaryDesc'))}" if job.get("salaryDesc") else "",
            f"工作地点：{location}" if location else "",
            f"学历要求：{clean_text(job.get('jobDegree'))}" if job.get("jobDegree") else "",
            f"工作经验：{clean_text(job.get('jobExperience'))}" if job.get("jobExperience") else "",
            f"职位标签：{labels}" if labels else "",
            f"技能要求：{skills}" if skills else "",
            f"招聘人：{contact} {clean_text(job.get('bossTitle'))}".strip() if contact or job.get("bossTitle") else "",
            f"公司行业：{clean_text(job.get('brandIndustry'))}" if job.get("brandIndustry") else "",
            f"公司规模：{clean_text(job.get('brandScaleName'))}" if job.get("brandScaleName") else "",
            f"福利待遇：{welfare}" if welfare else "",
        ]
        body = "\n".join(line for line in lines if line)
        if not (company or role or body):
            continue
        events.append(RecruitingEvent(
            eventType="job",
            company=company,
            role=role,
            contactName=contact,
            messageBody=body,
            sourceUrl=source_url,
            capturedAt=now_iso(),
            raw={"strategy": "job_search_api", "fieldCount": len(job)},
        ))
    return events


def build_search_url(keyword: str, city: str) -> str:
    return f"https://www.zhipin.com/web/geek/job?query={quote(keyword)}&city={quote(city or BOSS_JOB_CITY)}"


def extract_dom_events(page) -> list[RecruitingEvent]:
    try:
        text = page.locator("body").inner_text(timeout=5000)
    except Exception:
        return []

    if is_invalid_dom_snapshot(text):
        return []

    lines = []
    for raw in text.splitlines():
        line = clean_text(raw.replace("#", "").replace("*", ""))
        if not line or len(line) > 180 or NOISE_RE.search(line):
            continue
        if not lines or lines[-1] != line:
            lines.append(line)

    joined = "\n".join(lines[:220])
    if not re.search(r"岗位|职位|公司|面试|笔试|测评|投递|简历|HR|招聘|沟通", joined):
        return []

    company = ""
    role = ""
    contact = ""
    company_patterns = [
        r"公司[:：\s]+([^\n]{2,50})",
        r"brandName[:：\s]+([^\n]{2,50})",
        r"([^\n]{2,40})(?:邀请你|邀请您|发来|已查看)",
    ]
    role_patterns = [
        r"岗位名称[:：\s]+([^\n]{2,80})",
        r"职位名称[:：\s]+([^\n]{2,80})",
        r"jobName[:：\s]+([^\n]{2,80})",
        r"([A-Za-z0-9+#/（）()·.\- \u4e00-\u9fa5]{2,60}(?:实习生|工程师|经理|专员|运营|开发|测试|产品|前端|后端|算法|客户端))",
    ]
    for pattern in company_patterns:
        match = re.search(pattern, joined, re.I)
        if match:
            company = clean_text(match.group(1))
            break
    for pattern in role_patterns:
        match = re.search(pattern, joined, re.I)
        if match:
            role = clean_text(match.group(1))
            break
    contact_match = re.search(r"(?:bossName|HR|联系人|招聘人)[:：\s]+([^\n]{2,20})", joined, re.I)
    if contact_match:
        contact = clean_text(contact_match.group(1))

    return [RecruitingEvent(
        company=company,
        role=role,
        contactName=contact,
        messageBody=joined[:1800],
        sourceUrl=page.url,
        capturedAt=now_iso(),
        raw={"strategy": "dom", "lineCount": len(lines)},
    )]


def is_invalid_dom_snapshot(text: str) -> bool:
    normalized = clean_text(text)
    if not normalized:
        return True
    if re.search(r"当前登录状态已失效|登录状态已失效|请先登录|登录/注册|扫码登录", normalized):
        return True
    if re.search(r"当前暂无消息|30天内暂无联系人|暂无联系人", normalized) and not re.search(r"岗位名称|职位名称|面试|笔试|测评|投递|不合适|录用|offer", normalized, re.I):
        return True
    return False


def open_browser_context(pw, args: argparse.Namespace):
    if args.cdp_url:
        try:
            browser = pw.chromium.connect_over_cdp(args.cdp_url)
            context = browser.contexts[0] if browser.contexts else browser.new_context()
            boss_pages = [
                item for item in context.pages
                if item.url and ("zhipin.com" in item.url or item.url == "about:blank")
            ]
            page = next((item for item in boss_pages if "zhipin.com" in item.url), None)
            page = page or (boss_pages[0] if boss_pages else context.new_page())
            try:
                page.bring_to_front()
            except Exception:
                pass
            return context, page, browser, False
        except Exception:
            # 如果调试端口不可用，退回到持久化 profile 启动模式。
            pass

    user_data_dir = str(Path(args.profile).resolve()) if args.profile else str(Path(".boss-crawler-profile").resolve())
    context = pw.chromium.launch_persistent_context(
        user_data_dir=user_data_dir,
        headless=False,
        channel="msedge" if args.channel == "msedge" else None,
        args=[
            "--disable-blink-features=AutomationControlled",
            "--no-first-run",
            "--no-default-browser-check",
            "--window-size=1280,900",
        ],
    )
    # Playwright 持久化上下文通常自带一个 about:blank 页。优先复用它，避免某些 Edge
    # 环境下关闭默认页后再 new_page 触发 Target.createTarget 失败。
    page = context.pages[0] if context.pages else context.new_page()
    try:
        page.bring_to_front()
    except Exception:
        pass
    return context, page, None, True


def close_browser_context(context, browser, owns_context: bool) -> None:
    try:
        if owns_context:
            context.close()
        # CDP 连接的是用户正在使用的登录窗口，不能由爬虫关闭。
    except Exception:
        pass


def run_job_search(args: argparse.Namespace) -> CrawlerResult:
    return CrawlerResult(
        ok=False,
        events=[],
        errors=["已按 BOSS 直聘 robots.txt 关闭默认职位搜索/JD 扫描采集；当前只保留用户登录后的聊天消息低频同步。"],
        meta={"strategy": "robots_compliance", "robotsUrl": BOSS_ROBOTS_URL},
    )

    # 历史搜索采集代码保留在下方作为审计参考；默认入口已返回，避免后台访问搜索/JD 路径。
    errors: list[str] = []
    events: list[RecruitingEvent] = []
    api_hits = 0
    responses_seen = 0
    keyword = clean_text(args.keyword)
    if not keyword:
        return CrawlerResult(ok=False, events=[], errors=["缺少职位关键词。"], meta={"strategy": "job_search_api_listen"})

    target_url = args.url if args.url and "zhipin.com" in args.url and "query=" in args.url else build_search_url(keyword, args.city)
    deadline = time.time() + args.timeout

    with sync_playwright() as p:
        context, page, browser, owns_context = open_browser_context(p, args)

        def on_response(response) -> None:
            nonlocal api_hits, responses_seen, events
            responses_seen += 1
            url = response.url
            if "zhipin.com" not in url or not re.search(r"job|search|zpgeek|wapi", url, re.I):
                return
            try:
                content_type = response.headers.get("content-type", "")
                if "json" not in content_type and not re.search(r"wapi|zpgeek|job", url, re.I):
                    return
                parsed = events_from_job_payload(response.json(), url)
                if parsed:
                    api_hits += 1
                    events.extend(parsed)
            except Exception:
                return

        page.on("response", on_response)
        try:
            page.goto(target_url, wait_until="domcontentloaded", timeout=args.timeout * 1000)
        except PlaywrightTimeoutError:
            errors.append("职位搜索页加载超时，可能需要在打开的浏览器中完成登录或安全验证。")

        pages = max(1, min(args.pages or 1, 50))
        for page_index in range(pages):
            if time.time() >= deadline or len(events) >= args.max_events:
                break
            try:
                page.mouse.wheel(0, 900)
                page.wait_for_timeout(3000)
                next_button = page.locator("a[ka='page-next'], .options-pages a.next, button:has-text('下一页')").first
                if page_index + 1 < pages and next_button.count() > 0:
                    try:
                        next_button.click(timeout=3000)
                        page.wait_for_timeout(3000)
                    except Exception:
                        page.mouse.wheel(0, 1200)
            except Exception:
                pass

        if not events:
            dom_events = extract_dom_events(page)
            for event in dom_events:
                event.eventType = "job"
            events.extend(dom_events)

        close_browser_context(context, browser, owns_context)

    unique: list[RecruitingEvent] = []
    seen = set()
    for event in events:
        if not event.eventId:
            event.eventId = stable_event_id(event)
        key = (event.company, event.role, event.sourceUrl, event.messageBody[:120])
        if key in seen:
            continue
        seen.add(key)
        unique.append(event)

    return CrawlerResult(
        ok=len(unique) > 0,
        events=unique[: args.max_events],
        errors=errors,
        meta={
            "strategy": "job_search_api_listen",
            "keyword": keyword,
            "city": args.city,
            "pages": pages,
            "responsesSeen": responses_seen,
            "apiHits": api_hits,
            "maxEvents": args.max_events,
        },
    )


def run(args: argparse.Namespace) -> CrawlerResult:
    if args.search_jobs or clean_text(args.keyword):
        return run_job_search(args)

    errors: list[str] = []
    events: list[RecruitingEvent] = []
    api_hits = 0
    responses_seen = 0
    login_expired = False
    debug_urls: list[str] = []
    deadline = time.time() + args.timeout

    with sync_playwright() as p:
        context, page, browser, owns_context = open_browser_context(p, args)

        if args.login_only:
            try:
                page.goto(BOSS_CHAT_URL, wait_until="domcontentloaded", timeout=20000)
                if page.url == "about:blank":
                    page.goto(BOSS_CHAT_URL, wait_until="load", timeout=20000)
            except Exception:
                pass
            print(json.dumps({
                "schemaVersion": 1,
                "crawlerId": "boss_python_playwright",
                "ok": False,
                "stage": "manual_login",
                "message": f"已打开 BOSS 登录页，请在 {args.login_wait} 秒内完成登录。"
            }, ensure_ascii=False), flush=True)
            if args.hold_open:
                print("BOSS 登录窗口已保持打开。请扫码/登录完成后，在本终端按回车退出...", flush=True)
                try:
                    input()
                except EOFError:
                    while True:
                        try:
                            if page.is_closed():
                                break
                            page.wait_for_timeout(1000)
                        except Exception:
                            break
                close_browser_context(context, browser, owns_context)
                return CrawlerResult(
                    ok=True,
                    events=[],
                    errors=[],
                    meta={"strategy": "manual_login_hold_open"},
                )
            deadline_login = time.time() + max(5, args.login_wait)
            while time.time() < deadline_login:
                try:
                    if page.is_closed():
                        break
                    page.wait_for_timeout(1000)
                except Exception:
                    break
            close_browser_context(context, browser, owns_context)
            return CrawlerResult(
                ok=True,
                events=[],
                errors=[],
                meta={"strategy": "manual_login", "loginWait": args.login_wait},
            )

        def on_response(response) -> None:
            nonlocal api_hits, responses_seen, events, login_expired, debug_urls
            responses_seen += 1
            url = response.url
            if "zhipin.com" not in url:
                return
            try:
                content_type = response.headers.get("content-type", "")
                if "json" not in content_type and not re.search(r"wapi|zpgeek|chat|message|friend|relation|user", url, re.I):
                    return
                data = response.json()
                if len(debug_urls) < 12:
                    sample = json.dumps(data, ensure_ascii=False)[:3000]
                    if re.search(r"lastMsg|lastMessageInfo|brandName|chatStatus|unreadMsgCount", sample):
                        debug_urls.append(url)
                if isinstance(data, dict) and re.search(r"登录状态已失效|请先登录|未登录|请登录", clean_text(data.get("message")), re.I):
                    login_expired = True
                    if "BOSS 登录状态已失效，请在弹出的 Edge 中重新登录后再同步。" not in errors:
                        errors.append("BOSS 登录状态已失效，请在弹出的 Edge 中重新登录后再同步。")
                parsed = events_from_api_payload(data, url)
                if parsed:
                    api_hits += 1
                    events.extend(parsed)
            except Exception:
                return

        page.on("response", on_response)
        target_url = args.url or BOSS_CHAT_URL
        try:
            page.goto(target_url, wait_until="domcontentloaded", timeout=args.timeout * 1000)
            if page.url == "about:blank":
                errors.append("BOSS 页面停留在 about:blank，未继续重进页面以避免反复开关窗口。")
        except PlaywrightTimeoutError:
            errors.append("页面加载超时，可能需要在打开的浏览器中完成登录或安全验证。")

        # 轻量滚动/等待触发接口，不做高频访问。这里不再反复 goto 聊天页，
        # 避免用户看到 chat 页面被连续打开/关闭。
        retry_count = 0
        while time.time() < deadline:
            try:
                page.mouse.wheel(0, 500)
                page.keyboard.press("End")
                page.wait_for_timeout(1000)
                page.keyboard.press("Home")
            except Exception:
                pass
            if len(events) >= args.max_events:
                break
            retry_count += 1
            if time.time() + 3 >= deadline:
                break

        if not events:
            events.extend(extract_dom_events(page))

        if not events and login_expired and args.login_wait > 0:
            errors.clear()
            login_deadline = time.time() + args.login_wait
            print(json.dumps({
                "schemaVersion": 1,
                "crawlerId": "boss_python_playwright",
                "ok": False,
                "stage": "waiting_login",
                "message": f"BOSS 登录状态已失效，已保持 Edge 窗口打开，请在 {args.login_wait} 秒内完成登录。"
            }, ensure_ascii=False), flush=True)

            # 登录阶段不要反复 reload，否则会打断扫码/验证码流程。
            try:
                if "login" not in page.url and "passport" not in page.url:
                    page.goto(BOSS_CHAT_URL, wait_until="domcontentloaded", timeout=15000)
            except Exception:
                pass

            while time.time() < login_deadline and not events:
                try:
                    page.wait_for_timeout(2500)
                    current_url = page.url
                    current_text = ""
                    try:
                        current_text = page.locator("body").inner_text(timeout=2000)
                    except Exception:
                        current_text = ""

                    logged_in = (
                        "zhipin.com" in current_url
                        and not re.search(r"登录|扫码|验证码|请先登录|登录状态已失效", current_text[:1200])
                    )
                    can_try_chat = "passport" not in current_url and "login" not in current_url and "user" not in current_url
                    elapsed_after_wait_start = args.login_wait - max(0, int(login_deadline - time.time()))
                    if logged_in or re.search(r"消息|沟通|聊天|职位|简历|我的", current_text[:2000]) or (can_try_chat and elapsed_after_wait_start % 10 < 3):
                        page.goto(target_url, wait_until="domcontentloaded", timeout=20000)
                        page.wait_for_timeout(2000)
                    page.mouse.wheel(0, 500)
                    page.wait_for_timeout(1500)
                    events.extend(extract_dom_events(page))
                except Exception:
                    pass
                if len(events) >= args.max_events:
                    break

            if not events:
                errors.append("等待登录超时：请确认已在弹出的 Edge 中完成 BOSS 登录后再次同步。")

        close_browser_context(context, browser, owns_context)

    # 去重
    unique: list[RecruitingEvent] = []
    seen = set()
    for event in events:
        if not event.eventId:
            event.eventId = stable_event_id(event)
        key = (event.company, event.role, event.contactName, event.messageBody[:120])
        if key in seen:
            continue
        seen.add(key)
        unique.append(event)

    return CrawlerResult(
        ok=len(unique) > 0,
        events=unique[: args.max_events],
        errors=errors,
        meta={
            "strategy": "api_listen_then_dom",
            "responsesSeen": responses_seen,
            "apiHits": api_hits,
            "maxEvents": args.max_events,
            "retries": retry_count,
            "debugUrls": debug_urls,
        },
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="BOSS 直聘本地登录态消息采集器")
    parser.add_argument("--url", default=BOSS_CHAT_URL)
    parser.add_argument("--profile", default=".jd-browser-profile")
    parser.add_argument("--timeout", type=int, default=45)
    parser.add_argument("--login-wait", type=int, default=120)
    parser.add_argument("--login-only", action="store_true")
    parser.add_argument("--max-events", type=int, default=30)
    parser.add_argument("--channel", default="msedge", choices=["msedge", "chromium"])
    parser.add_argument("--cdp-url", default="", help="已打开浏览器的 CDP 地址，例如 http://127.0.0.1:9224。")
    parser.add_argument("--search-jobs", action="store_true", help="采集职位搜索列表，而不是聊天消息。")
    parser.add_argument("--hold-open", action="store_true", help="登录模式下保持浏览器打开，直到终端按回车。")
    parser.add_argument("--keyword", default="", help="职位搜索关键词，例如：大模型开发实习生。")
    parser.add_argument("--city", default=BOSS_JOB_CITY, help="BOSS 城市编码，默认全国。")
    parser.add_argument("--pages", type=int, default=1, help="低频翻页页数，默认 1。")
    args = parser.parse_args()

    try:
        result = run(args)
    except Exception as exc:  # 保证 stdout 永远是 JSON，方便 Node 桥接。
        result = CrawlerResult(ok=False, events=[], errors=[str(exc)], meta={"strategy": "api_listen_then_dom"})

    print(json.dumps({
        "schemaVersion": 1,
        "crawlerId": "boss_python_playwright",
        "ok": result.ok,
        "events": [asdict(event) for event in result.events],
        "errors": result.errors,
        "meta": result.meta,
    }, ensure_ascii=False))
    return 0 if result.ok else 2


if __name__ == "__main__":
    raise SystemExit(main())
