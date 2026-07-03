import http from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { URL } from "node:url";
import WebSocket from "ws";

const port = Number(process.env.JD_PROXY_PORT ?? 8787);
const browserDebugPort = Number(process.env.JD_BROWSER_DEBUG_PORT ?? 9223);
const bossCrawlerDebugPort = Number(process.env.BOSS_CRAWLER_DEBUG_PORT ?? 9224);
const browserProfileDir = join(process.cwd(), ".jd-browser-profile");
const bossCrawlerProfileDir = join(process.cwd(), ".boss-crawler-profile");
const bossChatUrl = "https://www.zhipin.com/web/geek/chat";
const maxBytes = 2_000_000;
const fetchTimeoutMs = 15000;
const pollTimeoutMs = 120_000;
const pollIntervalMs = 2500;
const emailSyncLookbackDays = Number(process.env.JD_EMAIL_SYNC_LOOKBACK_DAYS ?? 30);
const emailSyncMaxMessages = Number(process.env.JD_EMAIL_SYNC_MAX_MESSAGES ?? 300);
const emailSyncMaxMessagesPerMailbox = Number(process.env.JD_EMAIL_SYNC_MAX_MESSAGES_PER_MAILBOX ?? 120);
const emailSyncMaxMailboxes = Number(process.env.JD_EMAIL_SYNC_MAX_MAILBOXES ?? 3);
const bossCrawlerPollMs = Number(process.env.BOSS_CRAWLER_POLL_MS ?? 45_000);
const bossCrawlerCacheTtlMs = Number(process.env.BOSS_CRAWLER_CACHE_TTL_MS ?? 5 * 60_000);
const bossCrawlerAutoStart = process.env.BOSS_CRAWLER_AUTO_START !== "0";
const bossCrawlerAutoOpenBackoffMs = Number(process.env.BOSS_CRAWLER_AUTO_OPEN_BACKOFF_MS ?? 10 * 60_000);
let browserProcess = null;
let bossCrawlerRefreshPromise = null;
let bossCrawlerAutoOpenPromise = null;
let lastBossCrawlerAutoOpenAt = 0;
let bossForegroundInteractionUntil = 0;
let bossMessageMonitorEnabled = bossCrawlerAutoStart;
let bossCrawlerCache = {
  schemaVersion: 1,
  crawlerId: "boss_python_playwright",
  ok: false,
  events: [],
  errors: ["BOSS 后台缓存尚未刷新。请先打开 BOSS 爬虫登录窗口，后台会自动采集。"],
  meta: {
    strategy: "boss_background_cache",
    cached: true,
    refreshing: false,
    refreshedAt: "",
    refreshStartedAt: "",
    refreshError: "",
    pollMs: bossCrawlerPollMs,
    monitorEnabled: bossMessageMonitorEnabled
  }
};

const server = http.createServer(async (request, response) => {
  setCorsHeaders(request, response);

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  const requestUrl = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);

  if (requestUrl.pathname === "/email/sync" && request.method === "POST") {
    try {
      const account = await readJsonBody(request);
      const result = await syncEmailAccount(account);
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        diagnostics: error?.diagnostics
      });
    }
    return;
  }

  if (requestUrl.pathname === "/email/launch-outlook" && request.method === "POST") {
    try {
      const context = await readJsonBody(request);
      const result = openNewOutlookApp(context);
      sendJson(response, result.ok ? 200 : 409, result);
    } catch (error) {
      sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (requestUrl.pathname === "/health") {
    sendJson(response, 200, { ok: true });
    return;
  }

  if (requestUrl.pathname === "/crawler/boss/check") {
    try {
      const result = await checkBossPythonCrawlerEnv();
      sendJson(response, result.ok ? 200 : 409, result);
    } catch (error) {
      sendJson(response, 500, {
        ok: false,
        env: process.env.JOBHUB_CRAWLER_CONDA_ENV || "jobhub_crawler",
        errors: [error instanceof Error ? error.message : String(error)]
      });
    }
    return;
  }

  if (requestUrl.pathname === "/crawler/boss/desktop/check") {
    try {
      const result = await checkBossDesktopEnv();
      sendJson(response, result.ok ? 200 : 409, result);
    } catch (error) {
      sendJson(response, 500, {
        ok: false,
        automation: "pyautogui",
        errors: [error instanceof Error ? error.message : String(error)]
      });
    }
    return;
  }

  if (requestUrl.pathname === "/crawler/boss/login") {
    try {
      const result = openBossLoginBrowser();
      sendJson(response, 200, {
        schemaVersion: 1,
        crawlerId: "boss_python_playwright",
        ok: true,
        events: [],
        errors: [],
        meta: {
          strategy: "edge_login_window",
          loginWait: Number(requestUrl.searchParams.get("wait") || 300),
          debugPort: bossCrawlerDebugPort
        },
        ...result
      });
    } catch (error) {
      sendJson(response, 500, {
        ok: false,
        events: [],
        errors: [error instanceof Error ? error.message : String(error)],
        meta: { strategy: "python_crawler_login" }
      });
    }
    return;
  }

  if (requestUrl.pathname === "/crawler/boss/open-login-window") {
    try {
      const result = openBossLoginBrowser();
      sendJson(response, 200, {
        ok: true,
        ...result,
        message: "已打开 BOSS 登录窗口。请在该窗口扫码/登录，登录态会保存到爬虫专用 profile。"
      });
    } catch (error) {
      sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (requestUrl.pathname === "/crawler/boss/open-default") {
    try {
      const browserPath = findBrowserExecutable();
      if (!browserPath) {
        sendJson(response, 404, { ok: false, error: "未找到系统默认 Chromium 浏览器。" });
        return;
      }
      const target = requestUrl.searchParams.get("url") || bossChatUrl;
      if (!isAllowedByBossRobots(target)) {
        sendJson(response, 403, { ok: false, error: "已按 BOSS 直聘 robots.txt 阻止打开该链接；BOSS 后台仅同步聊天页消息。" });
        return;
      }
      spawn(browserPath, [target], { detached: true, stdio: "ignore" }).unref();
      sendJson(response, 200, { ok: true, browserPath, url: target });
    } catch (error) {
      sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (requestUrl.pathname === "/crawler/boss/open-user-url") {
    try {
      const target = normalizeBossUserOpenableUrl(requestUrl.searchParams.get("url") ?? "");
      const draft = requestUrl.searchParams.get("draft") ?? "";
      if (!target) {
        sendJson(response, 400, { ok: false, error: "BOSS 链接无效，无法打开。" });
        return;
      }
      const browserPath = findBrowserExecutable();
      if (!browserPath) {
        sendJson(response, 404, { ok: false, error: "未找到 Chrome/Edge/Brave。" });
        return;
      }
      mkdirSync(bossCrawlerProfileDir, { recursive: true });
      spawn(
        browserPath,
        [
          `--user-data-dir=${bossCrawlerProfileDir}`,
          `--remote-debugging-port=${bossCrawlerDebugPort}`,
          "--remote-allow-origins=*",
          "--no-first-run",
          "--no-default-browser-check",
          target
        ],
        { detached: true, stdio: "ignore", windowsHide: false }
      ).unref();
      const assist = /^https?:\/\/[^/]+\/job_detail\//i.test(target)
        ? await runBossJobDetailAssist({ url: target, draft }).catch((error) => ({
            ok: false,
            automation: "pyautogui",
            mode: "job-detail",
            visualError: error instanceof Error ? error.message : String(error)
          }))
        : { ok: true, automation: "none", mode: "open-url" };
      sendJson(response, 200, { ok: true, url: target, assist });
    } catch (error) {
      sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (requestUrl.pathname === "/crawler/boss") {
    try {
      const forceRefresh = requestUrl.searchParams.get("refresh") === "1";
      const result = forceRefresh
        ? await refreshBossCrawlerCache({ reason: "manual_refresh", force: true })
        : getBossCrawlerCachedResponse();
      if (!forceRefresh && bossMessageMonitorEnabled && shouldRefreshBossCrawlerCache()) {
        void refreshBossCrawlerCache({ reason: "cache_read_stale" });
      }
      sendJson(response, result.ok ? 200 : 409, result);
    } catch (error) {
      sendJson(response, 500, {
        ok: false,
        events: [],
        errors: [error instanceof Error ? error.message : String(error)],
        meta: { strategy: "python_crawler" }
      });
    }
    return;
  }

  if (requestUrl.pathname === "/crawler/boss/open-chat") {
    try {
      const context = {
        company: requestUrl.searchParams.get("company") ?? "",
        contactName: requestUrl.searchParams.get("contactName") ?? "",
        role: requestUrl.searchParams.get("role") ?? "",
        summary: requestUrl.searchParams.get("summary") ?? "",
        draft: requestUrl.searchParams.get("draft") ?? "",
        bestEffortSearch: requestUrl.searchParams.get("bestEffortSearch") === "1",
        clickFirstResult: requestUrl.searchParams.get("clickFirstResult") === "1"
      };
      markBossForegroundInteraction("manual_open_chat", 5 * 60_000);
      const result = await openBossManualChatBrowser(context);
      sendJson(response, 200, { ok: true, url: result.url, assist: result.assist });
    } catch (error) {
      sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (requestUrl.pathname === "/crawler/boss/messages/status") {
    sendJson(response, 200, getBossCrawlerCachedResponse());
    return;
  }

  if (requestUrl.pathname === "/crawler/boss/messages/start" && request.method === "POST") {
    bossMessageMonitorEnabled = true;
    bossCrawlerCache = withBossMonitorMeta(bossCrawlerCache, {
      monitorEnabled: true,
      refreshing: true,
      lastReason: "message_monitor_start"
    });
    await ensureBossCrawlerWindow("message_monitor_start", {
      manual: true,
      minimized: false,
      waitMs: 15_000
    });
    void refreshBossCrawlerCache({ reason: "message_monitor_start", force: true });
    sendJson(response, 202, getBossCrawlerCachedResponse());
    return;
  }

  if (requestUrl.pathname === "/crawler/boss/messages/stop" && request.method === "POST") {
    bossMessageMonitorEnabled = false;
    bossCrawlerCache = withBossMonitorMeta(bossCrawlerCache, {
      monitorEnabled: false,
      refreshing: false,
      lastReason: "message_monitor_stop"
    });
    sendJson(response, 200, getBossCrawlerCachedResponse());
    return;
  }

  if (requestUrl.pathname === "/crawler/boss/messages/refresh" && request.method === "POST") {
    try {
      bossMessageMonitorEnabled = true;
      void refreshBossCrawlerCache({ reason: "message_monitor_manual_refresh", force: true });
      sendJson(response, 202, getBossCrawlerCachedResponse());
    } catch (error) {
      sendJson(response, 500, {
        ok: false,
        events: [],
        errors: [error instanceof Error ? error.message : String(error)],
        meta: { strategy: "boss_message_monitor", monitorEnabled: bossMessageMonitorEnabled }
      });
    }
    return;
  }

  if (requestUrl.pathname === "/crawler/boss/status") {
    sendJson(response, 200, getBossCrawlerCachedResponse());
    return;
  }

  if (requestUrl.pathname === "/crawler/boss/refresh") {
    try {
      void refreshBossCrawlerCache({ reason: "manual_async_refresh", force: true });
      sendJson(response, 202, getBossCrawlerCachedResponse());
    } catch (error) {
      sendJson(response, 500, {
        ok: false,
        events: [],
        errors: [error instanceof Error ? error.message : String(error)],
        meta: { strategy: "boss_background_cache" }
      });
    }
    return;
  }

  if (requestUrl.pathname === "/crawler/boss/jobs") {
    sendJson(response, 403, {
      ok: false,
      events: [],
      errors: ["已按 BOSS 直聘 robots.txt 关闭默认职位搜索/JD 扫描采集；当前只保留用户登录后的聊天消息低频同步。"],
      meta: {
        strategy: "robots_compliance",
        robotsUrl: "https://www.zhipin.com/robots.txt"
      }
    });
    return;
  }

  if (requestUrl.pathname === "/debug/pages") {
    try {
      const pages = await listAllDebugPages();
      const summaries = await Promise.all(
        pages.slice(0, 8).map(async (page) => {
          let preview = "";
          try {
            const rendered = await readRenderedPageWithSelectors(page.webSocketDebuggerUrl, { bringToFront: false });
            preview = rendered.text.slice(0, 1000);
          } catch { /* ignore */ }
          return {
            title: page.title ?? "",
            url: page.url ?? "",
            type: page.type,
            hasJobContent: looksLikeJobText(preview),
            preview
          };
        })
      );
      sendJson(response, 200, { ok: true, pages: summaries });
    } catch (error) {
      sendJson(response, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
    return;
  }

  if (requestUrl.pathname === "/debug/read-url") {
    const target = requestUrl.searchParams.get("url") ?? "";
    if (!isAllowedTarget(target)) {
      sendJson(response, 400, { ok: false, error: "url 参数无效或不允许访问。" });
      return;
    }
    if (!isAllowedByBossRobots(target)) {
      sendJson(response, 403, { ok: false, error: "已按 BOSS 直聘 robots.txt 阻止读取该链接；BOSS 后台仅同步聊天页消息。" });
      return;
    }
    try {
      const rendered = await readUrlWithLocalBrowser(target);
      sendJson(response, rendered.ok ? 200 : 409, rendered);
    } catch (error) {
      sendJson(response, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
    return;
  }

  if (requestUrl.pathname === "/debug/open-url") {
    const target = requestUrl.searchParams.get("url") ?? "";
    if (!isAllowedTarget(target)) {
      sendJson(response, 400, { ok: false, error: "url 参数无效或不允许访问。" });
      return;
    }
    if (!isAllowedByBossRobots(target)) {
      sendJson(response, 403, { ok: false, error: "已按 BOSS 直聘 robots.txt 阻止打开该链接；BOSS 后台仅同步聊天页消息。" });
      return;
    }
    try {
      const browserPath = findBrowserExecutable();
      if (!browserPath) {
        sendJson(response, 404, { ok: false, error: "未找到 Chrome/Edge。" });
        return;
      }
      await ensureBrowser(browserPath, target, { interactive: true });
      const page = await openOrFocusDebugPage(browserDebugPort, target, { interactive: true });
      const context = {
        company: requestUrl.searchParams.get("company") ?? "",
        contactName: requestUrl.searchParams.get("contactName") ?? "",
        role: requestUrl.searchParams.get("role") ?? "",
        summary: requestUrl.searchParams.get("summary") ?? "",
        draft: requestUrl.searchParams.get("draft") ?? ""
      };
      const assist = page.webSocketDebuggerUrl
        ? await prepareRecruitingSourcePage(page.webSocketDebuggerUrl, context, "招聘来源定位").catch((error) => ({
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          }))
        : { ok: false, error: "来源页面未返回调试连接" };
      sendJson(response, 200, { ok: true, url: page.url ?? target, assist });
    } catch (error) {
      sendJson(response, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
    return;
  }

  if (requestUrl.pathname === "/debug/read-current") {
    try {
      const pages = await listAllDebugPages();
      const jobPages = pages
        .filter((page) => page.type === "page" && page.webSocketDebuggerUrl)
        .sort((left, right) => pagePriority(right) - pagePriority(left));
      if (jobPages.length === 0) {
        sendJson(response, 404, {
          ok: false,
          error: "没有找到可读取的浏览器页面。请先打开一个招聘页面。"
        });
        return;
      }
      const results = [];
      for (const page of jobPages.slice(0, 3)) {
        try {
          if (page.url && !isAllowedByBossRobots(page.url)) {
            results.push({ title: page.title ?? "", url: page.url ?? "", ok: false, text: "", snippet: "已按 BOSS 直聘 robots.txt 跳过该页面。" });
            continue;
          }
          const rendered = await readRenderedPageWithSelectors(page.webSocketDebuggerUrl, { bringToFront: false });
          results.push({
            title: page.title ?? "",
            url: page.url ?? "",
            ok: looksLikeJobText(rendered.text) && !detectBlockedPage(rendered.text, rendered.url),
            text: rendered.text,
            snippet: rendered.text.slice(0, 800)
          });
        } catch {
          results.push({ title: page.title ?? "", url: page.url ?? "", ok: false, text: "" });
        }
      }
      const best = results.find((r) => r.ok) ?? results[0] ?? { ok: false, text: "", url: "" };
      sendJson(response, 200, {
        ok: best.ok,
        text: best.text,
        url: best.url,
        pages: results.map((r) => ({ title: r.title, url: r.url, ok: r.ok }))
      });
    } catch (error) {
      sendJson(response, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
    return;
  }

  if (requestUrl.pathname !== "/fetch") {
    sendJson(response, 404, { ok: false, error: "Not found" });
    return;
  }

  const target = requestUrl.searchParams.get("url") ?? "";
  if (!isAllowedTarget(target)) {
    sendJson(response, 400, { ok: false, error: "Only http/https public URLs are supported" });
    return;
  }
  if (!isAllowedByBossRobots(target)) {
    sendJson(response, 403, {
      ok: false,
      status: 403,
      statusText: "Blocked by robots policy",
      url: target,
      error: "已按 BOSS 直聘 robots.txt 阻止读取该链接；BOSS 后台仅同步聊天页消息。"
    });
    return;
  }

  try {
    const fetched = await fetch(target, {
      redirect: "follow",
      signal: AbortSignal.timeout(fetchTimeoutMs),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36 JobHubAgent/0.1",
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.7"
      }
    });

    const contentType = fetched.headers.get("content-type") ?? "";
    const arrayBuffer = await fetched.arrayBuffer();
    const bytes = Buffer.from(arrayBuffer).subarray(0, maxBytes);
    const text = bytes.toString("utf8");
    const blockedReason = detectBlockedPage(text, fetched.url);

    if (blockedReason) {
      const rendered = await tryRenderWithLocalBrowser(target);
      if (rendered.ok) {
        sendJson(response, 200, {
          ok: true,
          status: 200,
          statusText: "OK",
          url: rendered.url,
          contentType: "text/plain; charset=utf-8",
          text: rendered.text,
          rendered: true
        });
        return;
      }

      sendJson(response, 409, {
        ok: false,
        status: 409,
        statusText: "Blocked by site verification",
        url: fetched.url,
        error: `${blockedReason} ${rendered.error}`
      });
      return;
    }

    sendJson(response, fetched.ok ? 200 : fetched.status, {
      ok: fetched.ok,
      status: fetched.status,
      statusText: fetched.statusText,
      url: fetched.url,
      contentType,
      text
    });
  } catch (error) {
    sendJson(response, 502, {
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[jd-proxy] listening on http://127.0.0.1:${port}`);
  if (bossMessageMonitorEnabled) {
    setTimeout(() => {
      void keepBossCrawlerWarm({ reason: "proxy_start" });
    }, 2000);
  }
});

setInterval(() => {
  if (!bossMessageMonitorEnabled) return;
  void keepBossCrawlerWarm({ reason: "background_poll" });
}, Math.max(30_000, bossCrawlerPollMs));

function setCorsHeaders(request, response) {
  const origin = request.headers.origin ?? "";
  const isLocalDevOrigin = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
  response.setHeader("Access-Control-Allow-Origin", isLocalDevOrigin ? origin : "*");
  response.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

async function readJsonBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

async function syncEmailAccount(account) {
  const { ImapFlow } = await import("imapflow");
  const { simpleParser } = await import("mailparser");
  const connection = await connectEmailClient(ImapFlow, account);
  const client = connection.client;
  const emails = [];
  const seenFingerprints = new Set();
  const diagnostics = {
    host: account.imapHost,
    port: Number(account.imapPort ?? 993),
    secure: connection.secure,
    connectionAttempts: connection.attempts,
    lookbackDays: emailSyncLookbackDays,
    maxMessages: emailSyncMaxMessages,
    maxMessagesPerMailbox: emailSyncMaxMessagesPerMailbox,
    maxMailboxes: emailSyncMaxMailboxes,
    scannedFolders: 0,
    scannedMessages: 0,
    candidateMessages: 0,
    returnedEmails: 0,
    skippedDuplicates: 0,
    folders: []
  };
  try {
    const mailboxes = await getEmailSyncMailboxes(client);
    const since = new Date(Date.now() - 1000 * 60 * 60 * 24 * emailSyncLookbackDays);

    for (const mailbox of mailboxes) {
      if (emails.length >= emailSyncMaxMessages) break;
      const folderDiagnostic = {
        path: mailbox.path,
        specialUse: mailbox.specialUse ?? "",
        scanned: 0,
        candidates: 0,
        returned: 0,
        errors: []
      };
      diagnostics.folders.push(folderDiagnostic);

      let lock;
      try {
        lock = await client.getMailboxLock(mailbox.path, {
          readOnly: true,
          acquireTimeout: 10_000,
          description: "job-hub-agent-email-sync"
        });
        diagnostics.scannedFolders += 1;
        const ids = await client.search({ since }, { uid: true });
        const mailboxMessageLimit = Math.max(
          1,
          Math.min(emailSyncMaxMessagesPerMailbox, emailSyncMaxMessages - emails.length)
        );
        const recentIds = Array.isArray(ids) ? ids.slice(-mailboxMessageLimit) : [];

        for (const uid of recentIds) {
          if (emails.length >= emailSyncMaxMessages) break;
          folderDiagnostic.scanned += 1;
          diagnostics.scannedMessages += 1;
          const message = await client.fetchOne(uid, { source: true, envelope: true, internalDate: true, uid: true }, { uid: true });
          if (!message?.source) continue;
          const parsed = await simpleParser(message.source);
          const subject = parsed.subject ?? message.envelope?.subject ?? "";
          const from = parsed.from?.text ?? message.envelope?.from?.map((item) => item.address).join(", ") ?? account.emailAddress ?? account.username;
          const body = parsed.text || parsed.html || "";
          const receivedAt = (message.internalDate ?? parsed.date ?? new Date()).toISOString();
          const combined = `${from}\n${subject}\n${body}`;
          if (!looksLikeRecruitingEmail(combined)) continue;
          folderDiagnostic.candidates += 1;
          diagnostics.candidateMessages += 1;
          const fingerprint = emailFingerprint({
            messageId: parsed.messageId ?? message.envelope?.messageId ?? "",
            from,
            subject,
            receivedAt
          });
          if (seenFingerprints.has(fingerprint)) {
            diagnostics.skippedDuplicates += 1;
            continue;
          }
          seenFingerprints.add(fingerprint);

          const uidPart = String(message.uid ?? uid);
          const id = isInboxPath(mailbox.path)
            ? `imap_${account.id}_${uidPart}`
            : `imap_${account.id}_${shortHash(`${mailbox.path}:${uidPart}:${fingerprint}`)}`;
          emails.push({
            id,
            from,
            subject,
            body,
            receivedAt,
            sourceUrl: buildEmailSourceUrl(account, {
              from,
              subject,
              receivedAt,
              messageId: parsed.messageId ?? message.envelope?.messageId ?? "",
              uid: message.uid
            })
          });
          folderDiagnostic.returned += 1;
          diagnostics.returnedEmails += 1;
        }
      } catch (error) {
        folderDiagnostic.errors.push(error instanceof Error ? error.message : String(error));
      } finally {
        lock?.release();
      }
    }
  } finally {
    await client.logout().catch(() => undefined);
  }
  return { ok: true, emails, diagnostics };
}

function openNewOutlookApp(context = {}) {
  const draft = String(context.draft ?? "").trim().slice(0, 4000);

  // 复制草稿到剪贴板
  if (draft && process.platform === "win32") {
    try {
      execFileSync("powershell", [
        "-NoProfile", "-Command",
        `Set-Clipboard -Value ${JSON.stringify(draft)}`
      ], { timeout: 3_000, windowsHide: true });
    } catch { /* best-effort */ }
  }

  // 关闭已有的 olk 进程避免多实例冲突
  if (process.platform === "win32") {
    try {
      execFileSync("powershell", [
        "-NoProfile", "-Command",
        "Get-Process -Name olk -ErrorAction SilentlyContinue | ForEach-Object { try { $_.CloseMainWindow() | Out-Null } catch {}; Start-Sleep -Milliseconds 800; if (-not $_.HasExited) { try { $_.Kill() } catch {} } }"
      ], { timeout: 5_000, windowsHide: true });
    } catch { /* best-effort */ }
  }

  // 启动新 Outlook
  const launched = spawnOutlookApp();
  return {
    ok: launched,
    draftCopied: Boolean(draft),
    message: launched
      ? (draft ? "已打开新 Outlook，回复已复制到剪切板" : "已打开新 Outlook")
      : "未能启动新 Outlook，请手动打开"
  };
}

function spawnOutlookApp() {
  if (process.platform !== "win32") return false;
  try {
    execFileSync("powershell", [
      "-NoProfile", "-Command",
      "$p = Get-Command olk.exe -ErrorAction SilentlyContinue; if ($p) { Start-Process -FilePath $p.Source } else { $lp = \"$env:LOCALAPPDATA\\Microsoft\\WindowsApps\\olk.exe\"; if (Test-Path $lp) { Start-Process -FilePath $lp } }"
    ], { timeout: 5_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function connectEmailClient(ImapFlow, account) {
  const attempts = buildEmailConnectionAttempts(account);
  const attemptDiagnostics = [];

  for (const attempt of attempts) {
    const client = new ImapFlow({
      host: attempt.host,
      port: attempt.port,
      secure: attempt.secure,
      doSTARTTLS: attempt.doSTARTTLS,
      auth: {
        user: account.username,
        pass: account.password
      },
      connectionTimeout: 12_000,
      greetingTimeout: 8_000,
      logger: false
    });

    try {
      await client.connect();
      attemptDiagnostics.push({
        host: attempt.host,
        port: attempt.port,
        secure: attempt.secure,
        doSTARTTLS: attempt.doSTARTTLS,
        ok: true
      });
      return { client, secure: attempt.secure, attempts: attemptDiagnostics };
    } catch (error) {
      const message = friendlyEmailConnectionError(error, attempt);
      attemptDiagnostics.push({
        host: attempt.host,
        port: attempt.port,
        secure: attempt.secure,
        doSTARTTLS: attempt.doSTARTTLS,
        ok: false,
        error: message
      });
      try {
        client.close();
      } catch {
        // Best-effort cleanup after a failed socket attempt.
      }
    }
  }

  const finalError = new Error(
    `邮箱 IMAP 连接失败：${attemptDiagnostics.map(formatEmailConnectionAttempt).join("；")}`
  );
  finalError.diagnostics = {
    host: account.imapHost,
    port: Number(account.imapPort ?? 993),
    connectionAttempts: attemptDiagnostics,
    scannedFolders: 0,
    scannedMessages: 0,
    candidateMessages: 0,
    returnedEmails: 0,
    folders: []
  };
  throw finalError;
}

function buildEmailConnectionAttempts(account) {
  const host = String(account.imapHost || "").trim();
  const port = Number(account.imapPort ?? 993);
  const configuredSecure = account.secure !== false;
  const preferredSecure = port === 993 ? true : port === 143 ? false : configuredSecure;
  const candidates = [
    { host, port, secure: preferredSecure, doSTARTTLS: preferredSecure ? undefined : undefined },
    { host, port, secure: !preferredSecure, doSTARTTLS: !preferredSecure ? undefined : undefined }
  ];
  if (port === 143) {
    candidates.push({ host, port, secure: false, doSTARTTLS: true });
  }

  const seen = new Set();
  return candidates.filter((attempt) => {
    const key = `${attempt.host}:${attempt.port}:${attempt.secure}:${attempt.doSTARTTLS ?? "auto"}`;
    if (!attempt.host || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function friendlyEmailConnectionError(error, attempt) {
  const raw = error instanceof Error ? error.message : String(error);
  if (/Maybe should use TLS|greeting/i.test(raw) && !attempt.secure) {
    return "服务器没有返回 IMAP 问候语，通常是端口需要 SSL/TLS；已自动尝试 TLS 模式。";
  }
  if (/Invalid login|Authentication failed|AUTHENTICATIONFAILED|LOGIN failed|Username and Password not accepted/i.test(raw)) {
    return "登录失败，请检查邮箱地址、用户名和授权码/应用专用密码。";
  }
  if (/certificate|self[- ]signed|unable to verify|CERT/i.test(raw)) {
    return "TLS 证书校验失败，请确认 IMAP Host 是否正确。";
  }
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|timeout/i.test(raw)) {
    return "无法连接 IMAP 服务器，请检查 Host、端口和网络。";
  }
  return raw;
}

function formatEmailConnectionAttempt(attempt) {
  const mode = attempt.secure ? "SSL/TLS" : attempt.doSTARTTLS ? "STARTTLS" : "非TLS";
  return `${attempt.host}:${attempt.port} ${mode} ${attempt.ok ? "成功" : `失败：${attempt.error}`}`;
}

async function getEmailSyncMailboxes(client) {
  let listed = [];
  try {
    listed = await client.list({ statusQuery: { messages: true } });
  } catch {
    listed = [];
  }
  const fallback = [{ path: "INBOX", name: "INBOX", flags: new Set(), specialUse: "\\Inbox" }];
  const mailboxes = listed.length > 0 ? listed : fallback;
  const explicitPaths = String(process.env.JD_EMAIL_SYNC_MAILBOXES ?? "")
    .split(",")
    .map((path) => path.trim())
    .filter(Boolean);

  if (explicitPaths.length > 0) {
    return explicitPaths
      .map((path) => ({ path, name: path.split(/[/.]/).at(-1) ?? path, flags: new Set() }))
      .slice(0, Math.max(1, emailSyncMaxMailboxes));
  }

  const selected = [];
  for (const mailbox of mailboxes) {
    if (!mailbox?.path || isNonSelectableMailbox(mailbox)) continue;
    if (shouldScanEmailMailbox(mailbox)) selected.push(mailbox);
  }
  if (!selected.some((mailbox) => isInboxPath(mailbox.path))) {
    const inbox = mailboxes.find((mailbox) => isInboxPath(mailbox.path));
    if (inbox) selected.push(inbox);
  }
  if (selected.length === 0) selected.push(fallback[0]);
  return dedupeMailboxes(selected)
    .sort((left, right) => mailboxPriority(left) - mailboxPriority(right))
    .slice(0, Math.max(1, emailSyncMaxMailboxes));
}

function shouldScanEmailMailbox(mailbox) {
  const path = String(mailbox.path ?? "");
  const name = String(mailbox.name ?? path);
  const specialUse = String(mailbox.specialUse ?? "");
  const text = `${path} ${name} ${specialUse}`;

  if (/\\(?:Sent|Drafts|Trash|Junk)/i.test(specialUse)) return false;
  if (/(已发送|发件|草稿|垃圾|废纸篓|deleted|trash|junk|spam|draft|sent)/i.test(text)) return false;
  if (isInboxPath(path)) return true;
  if (/\\(?:All|Archive|Inbox)/i.test(specialUse)) return true;
  return /(all mail|all-mail|archive|archives|归档|所有邮件|全部邮件|收件|招聘|求职|校招|实习|offer|hr|ats|boss|牛客|智联|前程|moka|北森|workday|greenhouse|lever)/i.test(text);
}

function isNonSelectableMailbox(mailbox) {
  const flags = mailbox.flags;
  return Boolean(flags?.has?.("\\Noselect") || flags?.has?.("\\NoSelect"));
}

function mailboxPriority(mailbox) {
  const path = String(mailbox.path ?? "");
  const specialUse = String(mailbox.specialUse ?? "");
  if (isInboxPath(path)) return 0;
  if (/\\All/i.test(specialUse) || /(all mail|所有邮件|全部邮件)/i.test(path)) return 1;
  if (/\\Archive/i.test(specialUse) || /(archive|归档)/i.test(path)) return 2;
  if (/(招聘|求职|校招|实习|offer|hr|ats|boss|牛客|智联|前程|moka|北森|workday|greenhouse|lever)/i.test(path)) return 3;
  return 9;
}

function dedupeMailboxes(mailboxes) {
  const seen = new Set();
  const output = [];
  for (const mailbox of mailboxes) {
    const key = String(mailbox.path ?? "").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    output.push(mailbox);
  }
  return output;
}

function isInboxPath(path) {
  return /^inbox$/i.test(String(path ?? ""));
}

function emailFingerprint({ messageId, from, subject, receivedAt }) {
  const id = String(messageId || "").replace(/[<>]/g, "").trim().toLowerCase();
  if (id) return `message-id:${id}`;
  return `fallback:${shortHash([
    String(from || "").trim().toLowerCase(),
    String(subject || "").replace(/\s+/g, " ").trim().toLowerCase(),
    String(receivedAt || "").slice(0, 19)
  ].join("|"))}`;
}

function shortHash(value) {
  return createHash("sha1").update(String(value)).digest("hex").slice(0, 16);
}

function base64Utf8(value) {
  return Buffer.from(String(value ?? ""), "utf8").toString("base64");
}

function buildEmailSourceUrl(account, email) {
  const address = String(account.emailAddress || account.username || "").trim();
  const host = String(account.imapHost || "").toLowerCase();
  const messageId = String(email.messageId || "").replace(/[<>]/g, "").trim();
  const fromAddress = extractEmailAddress(email.from);
  const subject = String(email.subject || "").replace(/\s+/g, " ").trim();
  const date = email.receivedAt ? new Date(email.receivedAt) : null;
  const dateToken = date && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : "";
  const query = [
    messageId ? `rfc822msgid:${messageId}` : "",
    fromAddress ? `from:${fromAddress}` : "",
    subject ? `subject:(${subject.slice(0, 80)})` : "",
    dateToken
  ].filter(Boolean).join(" ");

  if (/outlook|office365|hotmail|live\.com/.test(host) || /@(outlook|hotmail|live)\./i.test(address)) {
    return `https://outlook.live.com/mail/0/search?q=${encodeURIComponent(query || subject || fromAddress || "招聘")}`;
  }

  if (/gmail|googlemail/.test(host) || /@gmail\.com$/i.test(address)) {
    return `https://mail.google.com/mail/u/${encodeURIComponent(address || "0")}/#search/${encodeURIComponent(query || subject || fromAddress || "招聘")}`;
  }

  const to = fromAddress || String(email.from || "").replace(/.*<([^>]+)>.*/, "$1");
  return `mailto:${to}?subject=${encodeURIComponent(subject)}`;
}

function extractEmailAddress(value) {
  return String(value || "").match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0] ?? "";
}

function looksLikeRecruitingEmail(text) {
  const normalized = String(text ?? "").replace(/\s+/g, " ").slice(0, 6000);
  const lower = normalized.toLowerCase();
  const negative = /spotify|netflix|steam|github|验证码|verification code|安全提醒|登录提醒|账单|发票|付款|订阅|newsletter|unsubscribe|退订|优惠|促销|广告|活动|营销|快递|物流|订单|invoice|receipt|payment|subscription|password reset/i;
  const offerSignal = /offer\s*(letter)?|录用|拟录用|录取|聘用|发放意向|意向书|入职通知|入职邀请|薪资沟通|薪资确认|薪酬确认|三方协议|签约|congratulations|congrats|恭喜.{0,12}(通过|加入|录用)/i.test(normalized);
  if (negative.test(lower) && !/(面试|笔试|测评|投递|简历|招聘|岗位|职位|校招|实习|录用|拟录用|录取|聘用|offer|入职通知|意向书|BOSS直聘|牛客|智联|前程无忧|Moka|北森|Workday|Greenhouse|Lever)/i.test(normalized)) {
    return false;
  }
  if (offerSignal) return true;

  const trustedPlatform = /BOSS直聘|zhipin|牛客|nowcoder|智联|zhaopin|前程无忧|51job|Moka|mokahr|北森|beisen|italent|Workday|Greenhouse|Lever|拉勾|lagou|猎聘|liepin/i.test(normalized);
  const processSignal = /面试|笔试|测评|投递|简历|录用|拟录用|录取|聘用|offer\s*(letter)?|入职|候选人|求职|招聘流程|申请进展|不合适|已查看|邀约|约面|背调|签约|三方协议/i.test(normalized);
  const jobSignal = /岗位|职位|校招|实习|全职|社招|HR|招聘|简历|申请/i.test(normalized);
  const jdSignal = /岗位职责|任职要求|职位描述|工作职责|Job Description|Responsibilities|Qualifications/i.test(normalized);

  return trustedPlatform || jdSignal || (processSignal && jobSignal);
}

function sendJson(response, status, data) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(data));
}

function isAllowedTarget(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return false;
    if (["localhost", "127.0.0.1", "0.0.0.0", "::1"].includes(url.hostname)) return false;
    if (/^(10|127|169\.254|192\.168)\./.test(url.hostname)) return false;
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(url.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function isAllowedByBossRobots(value) {
  try {
    const url = new URL(value);
    if (!/(^|\.)zhipin\.com$/i.test(url.hostname)) return true;
    if (url.search) return false;
    if (/^\/job_detail\/l[^/]*\.html$/i.test(url.pathname)) return false;
    if (/^\/job_detail\//i.test(url.pathname)) return false;
    if (/^\/web\/geek\/job\b/i.test(url.pathname)) return false;
    return url.pathname === "/web/geek/chat" || !/\/(job|job_detail|wapi|zpgeek)\b/i.test(url.pathname);
  } catch {
    return false;
  }
}

function isBossUserOpenableUrl(value) {
  return Boolean(normalizeBossUserOpenableUrl(value));
}

function normalizeBossUserOpenableUrl(value) {
  try {
    const raw = String(value || "").trim().replace(/[，。；、,.!?！？]+$/g, "");
    const parsed = new URL(raw);
    if (!isAllowedTarget(parsed.toString())) return "";
    if (!/(^|\.)zhipin\.com$/i.test(parsed.hostname)) return "";
    if (/^\/job_detail\/[^/]+\.html$/i.test(parsed.pathname) || parsed.pathname === "/web/geek/chat") {
      return parsed.toString();
    }
  } catch {
    // Fallback below extracts a clean BOSS URL from surrounding text.
  }
  const match = String(value || "").match(/https?:\/\/(?:[^/\s"'<>）)】]+\.)?zhipin\.com\/(?:job_detail\/[^/\s"'<>）)】]+?\.html(?:\?[A-Za-z0-9._~%=&+\-]*)?|web\/geek\/chat)/i);
  if (!match) return "";
  try {
    const parsed = new URL(match[0].replace(/[，。；、,.!?！？]+$/g, ""));
    if (!isAllowedTarget(parsed.toString())) return "";
    if (!/(^|\.)zhipin\.com$/i.test(parsed.hostname)) return "";
    if (/^\/job_detail\/[^/]+\.html$/i.test(parsed.pathname) || parsed.pathname === "/web/geek/chat") {
      return parsed.toString();
    }
    return "";
  } catch {
    return "";
  }
}

function detectBlockedPage(text, finalUrl) {
  if (/zhipin\.com\/web\/passport\/zp\/security\.html/i.test(finalUrl) || /请稍候\s*-\s*BOSS直聘|安全验证/.test(text)) {
    return "BOSS 直聘返回了安全校验页，不是 JD 正文。";
  }
  if (/登录|验证码|人机验证|访问过于频繁|请完成验证/.test(text) && text.length < 5000) {
    return "目标网站返回了登录/验证码/安全验证页面。";
  }
  return "";
}

async function runBossPythonCrawler({
  url,
  timeout,
  maxEvents,
  loginWait,
  loginOnly = false,
  searchJobs = false,
  keyword = "",
  city = "100010000",
  pages = 1
}) {
  const scriptPath = join(process.cwd(), "crawler", "boss_crawler.py");
  if (!existsSync(scriptPath)) {
    throw new Error("未找到 crawler/boss_crawler.py");
  }
  if (searchJobs) {
    return {
      schemaVersion: 1,
      crawlerId: "boss_python_playwright",
      ok: false,
      events: [],
      errors: ["已按 BOSS 直聘 robots.txt 关闭默认职位搜索/JD 扫描采集；当前只保留用户登录后的聊天消息低频同步。"],
      meta: { strategy: "robots_compliance", robotsUrl: "https://www.zhipin.com/robots.txt" }
    };
  }
  if (url && !isAllowedByBossRobots(url)) {
    return {
      schemaVersion: 1,
      crawlerId: "boss_python_playwright",
      ok: false,
      events: [],
      errors: ["已按 BOSS 直聘 robots.txt 阻止访问该 BOSS 链接；当前只保留聊天页低频同步。"],
      meta: { strategy: "robots_compliance", robotsUrl: "https://www.zhipin.com/robots.txt", url }
    };
  }

  const python = findCrawlerPythonExecutable();
  const cdpUrl = await isBossCrawlerDebugAvailable()
    ? `http://127.0.0.1:${bossCrawlerDebugPort}`
    : "";
  if (!cdpUrl && !searchJobs && !loginOnly) {
    return {
      schemaVersion: 1,
      crawlerId: "boss_python_playwright",
      ok: false,
      events: [],
      errors: [
        `未检测到 BOSS 爬虫登录窗口的调试端口 ${bossCrawlerDebugPort}。请先点击“登录 BOSS 账号（爬虫窗口）”，在弹出的 Edge 中登录并保持窗口打开后再同步。`
      ],
      meta: { strategy: "python_crawler", debugPort: bossCrawlerDebugPort, cdpConnected: false }
    };
  }
  const args = [
    scriptPath,
    "--profile",
    bossCrawlerProfileDir,
    "--url",
    url,
    "--timeout",
    String(Math.max(10, Math.min(timeout || 45, 180))),
    "--login-wait",
    String(Math.max(0, Math.min(loginWait ?? 120, 600))),
    ...(loginOnly ? ["--login-only"] : []),
    ...(loginOnly ? ["--hold-open"] : []),
    ...(searchJobs ? [
      "--search-jobs",
      "--keyword",
      keyword,
      "--city",
      city,
      "--pages",
      String(Math.max(1, Math.min(pages || 1, 50)))
    ] : []),
    "--max-events",
    String(Math.max(1, Math.min(maxEvents || 30, 100))),
    "--channel",
    "msedge"
  ];
  if (cdpUrl) {
    args.push("--cdp-url", cdpUrl);
  }
  const command = python.command;
  const finalArgs = [...python.argsPrefix, ...args];

  const output = await collectProcessOutput(command, finalArgs, {
    timeoutMs: Math.max(20_000, (timeout + (loginWait ?? 0) + 30) * 1000)
  });
  const jsonLine = output.stdout.trim().split(/\r?\n/).reverse().find((line) => /^\s*\{/.test(line));
  if (!jsonLine) {
    return {
      schemaVersion: 1,
      crawlerId: "boss_python_playwright",
      ok: false,
      events: [],
      errors: [output.stderr || output.stdout || "Python 爬虫未返回 JSON"],
      meta: { strategy: "python_crawler", exitCode: output.code }
    };
  }
  const parsed = JSON.parse(jsonLine);
  return {
    schemaVersion: parsed.schemaVersion ?? 1,
    crawlerId: parsed.crawlerId ?? "boss_python_playwright",
    ok: Boolean(parsed.ok),
    events: Array.isArray(parsed.events) ? parsed.events : [],
    errors: Array.isArray(parsed.errors) ? parsed.errors : [],
    meta: { ...(parsed.meta ?? {}), strategy: "python_crawler", exitCode: output.code }
  };
}

function openBossLoginBrowser(options = {}) {
  const browserPath = findBrowserExecutable();
  if (!browserPath) {
    throw new Error("未找到 Chrome/Edge/Brave。");
  }
  mkdirSync(bossCrawlerProfileDir, { recursive: true });
  const target = options.initialUrl ?? bossChatUrl;
  spawn(
    browserPath,
    [
      `--user-data-dir=${bossCrawlerProfileDir}`,
      `--remote-debugging-port=${bossCrawlerDebugPort}`,
      "--remote-allow-origins=*",
      "--no-first-run",
      "--no-default-browser-check",
      ...(options.minimized ? ["--start-minimized"] : []),
      "--new-window",
      target
    ],
    { detached: true, stdio: "ignore", windowsHide: false }
  ).unref();
  if (!options.skipInitialRefresh) {
    setTimeout(() => {
      void refreshBossCrawlerCache({ reason: "login_window_opened" });
    }, 8_000);
  }
  return {
    browserPath,
    profileDir: bossCrawlerProfileDir,
    debugPort: bossCrawlerDebugPort,
    cdpUrl: `http://127.0.0.1:${bossCrawlerDebugPort}`,
    url: target,
    autoStarted: Boolean(options.autoStarted)
  };
}

async function openBossManualChatBrowser(context = {}) {
  const browserPath = findBrowserExecutable();
  if (!browserPath) {
    throw new Error("未找到 Chrome/Edge/Brave。");
  }

  mkdirSync(bossCrawlerProfileDir, { recursive: true });

  const windowLeft = Number(process.env.BOSS_MANUAL_WINDOW_LEFT ?? 80);
  const windowTop = Number(process.env.BOSS_MANUAL_WINDOW_TOP ?? 60);
  const windowWidth = Number(process.env.BOSS_MANUAL_WINDOW_WIDTH ?? 1280);
  const windowHeight = Number(process.env.BOSS_MANUAL_WINDOW_HEIGHT ?? 900);

  spawn(
    browserPath,
    [
      `--user-data-dir=${bossCrawlerProfileDir}`,
      `--remote-debugging-port=${bossCrawlerDebugPort}`,
      "--remote-allow-origins=*",
      "--no-first-run",
      "--no-default-browser-check",
      `--window-position=${windowLeft},${windowTop}`,
      `--window-size=${windowWidth},${windowHeight}`,
      "--new-window",
      bossChatUrl
    ],
    { detached: true, stdio: "ignore", windowsHide: false }
  ).unref();

  const assist = await runBossSystemChatAssist(context, {
    windowLeft,
    windowTop,
    windowWidth,
    windowHeight
  }).catch((error) => ({
    ok: false,
    manualMode: true,
    devtoolsAvoided: true,
    visualSearched: false,
    resultClicked: false,
    visualError: error instanceof Error ? error.message : String(error)
  }));

  return {
    browserPath,
    profileDir: bossCrawlerProfileDir,
    url: bossChatUrl,
    assist
  };
}

async function closeBossDebugBrowserIfAny() {
  if (process.platform !== "win32") return { ok: true, closed: 0 };
  const script = `
$ErrorActionPreference = "SilentlyContinue"
$connections = Get-NetTCPConnection -LocalPort ${bossCrawlerDebugPort} -State Listen
$closed = 0
foreach ($connection in $connections) {
  $process = Get-Process -Id $connection.OwningProcess -ErrorAction SilentlyContinue
  if ($process -and $process.ProcessName -match "^(msedge|chrome|brave)$") {
    Stop-Process -Id $process.Id -Force
    $closed += 1
  }
}
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Write-Output (@{ ok = $true; closed = $closed } | ConvertTo-Json -Compress)
`;
  return runPowerShellJson(script, 8_000).catch(() => ({ ok: false, closed: 0 }));
}

async function runBossSystemChatAssist(context = {}, windowBounds = {}) {
  if (process.platform !== "win32") {
    return {
      ok: true,
      manualMode: true,
      devtoolsAvoided: true,
      visualSearched: false,
      resultClicked: false,
      message: "已打开 BOSS 普通窗口；非 Windows 环境不执行系统级搜索。"
    };
  }

  const automation = String(process.env.BOSS_MANUAL_AUTOMATION ?? "pyautogui").toLowerCase();
  if (automation !== "powershell") {
    return runBossPyGuiChatAssist(context, windowBounds).catch((error) => ({
      ok: false,
      automation: "pyautogui",
      manualMode: true,
      devtoolsAvoided: true,
      systemInput: false,
      visualSearched: false,
      resultClicked: false,
      visualError: error instanceof Error ? error.message : String(error)
    }));
  }

  const shouldBestEffortSearch = context.bestEffortSearch === true || String(context.bestEffortSearch) === "1";
  if (!shouldBestEffortSearch) {
    return runBossPassiveSystemAssist(context).catch((error) => ({
      ok: false,
      manualMode: true,
      devtoolsAvoided: true,
      systemInput: false,
      visualSearched: false,
      resultClicked: false,
      visualError: error instanceof Error ? error.message : String(error)
    }));
  }

  const keyword = bossConversationSearchKeyword(context);
  const clickFirstResult = context.clickFirstResult === true || String(context.clickFirstResult) === "1";
  const company = String(context.company || "").replace(/\s+/g, " ").trim();
  const contactName = String(context.contactName || "").replace(/\s+/g, " ").trim();
  const role = String(context.role || "").replace(/\s+/g, " ").trim();
  const summary = String(context.summary || "").replace(/\s+/g, " ").trim().slice(0, 160);
  if (!keyword) {
    await showBossSystemAssistToast({ company, contactName, role, summary, keyword: "" });
    return {
      ok: true,
      manualMode: true,
      devtoolsAvoided: true,
      visualSearched: false,
      resultClicked: false
    };
  }

  const left = Number(windowBounds.windowLeft ?? 80);
  const top = Number(windowBounds.windowTop ?? 60);
  const width = Number(windowBounds.windowWidth ?? 1280);
  const height = Number(windowBounds.windowHeight ?? 900);
  const searchX = process.env.BOSS_MANUAL_SEARCH_X ? Number(process.env.BOSS_MANUAL_SEARCH_X) : -1;
  const searchY = process.env.BOSS_MANUAL_SEARCH_Y ? Number(process.env.BOSS_MANUAL_SEARCH_Y) : -1;
  const resultX = process.env.BOSS_MANUAL_RESULT_X ? Number(process.env.BOSS_MANUAL_RESULT_X) : -1;
  const resultY = process.env.BOSS_MANUAL_RESULT_Y ? Number(process.env.BOSS_MANUAL_RESULT_Y) : -1;
  const searchOffsetX = Number(process.env.BOSS_MANUAL_SEARCH_OFFSET_X ?? 290);
  const searchOffsetY = Number(process.env.BOSS_MANUAL_SEARCH_OFFSET_Y ?? 215);
  const searchButtonOffsetX = Number(process.env.BOSS_MANUAL_SEARCH_BUTTON_OFFSET_X ?? 475);
  const searchButtonOffsetY = Number(process.env.BOSS_MANUAL_SEARCH_BUTTON_OFFSET_Y ?? searchOffsetY);
  const resultOffsetX = Number(process.env.BOSS_MANUAL_RESULT_OFFSET_X ?? searchOffsetX);
  const resultOffsetY = Number(process.env.BOSS_MANUAL_RESULT_OFFSET_Y ?? 300);
  const searchRatioX = Number(process.env.BOSS_MANUAL_SEARCH_RATIO_X ?? 0.242);
  const searchRatioY = Number(process.env.BOSS_MANUAL_SEARCH_RATIO_Y ?? 0.256);
  const searchButtonRatioX = Number(process.env.BOSS_MANUAL_SEARCH_BUTTON_RATIO_X ?? 0.387);
  const searchButtonRatioY = Number(process.env.BOSS_MANUAL_SEARCH_BUTTON_RATIO_Y ?? searchRatioY);
  const resultRatioX = Number(process.env.BOSS_MANUAL_RESULT_RATIO_X ?? searchRatioX);
  const resultRatioY = Number(process.env.BOSS_MANUAL_RESULT_RATIO_Y ?? 0.411);
  const startupDelayMs = Number(process.env.BOSS_MANUAL_STARTUP_DELAY_MS ?? 4500);

  const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public struct JobHubRect {
  public int Left;
  public int Top;
  public int Right;
  public int Bottom;
}
public static class JobHubNativeInput {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extraInfo);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out JobHubRect rect);
}
"@
[JobHubNativeInput]::SetProcessDPIAware() | Out-Null

$ErrorActionPreference = "SilentlyContinue"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$keyword = ${JSON.stringify(keyword)}
$company = ${JSON.stringify(company)}
$contactName = ${JSON.stringify(contactName)}
$role = ${JSON.stringify(role)}
$summary = ${JSON.stringify(summary)}
$clickFirstResult = ${clickFirstResult ? "$true" : "$false"}
$configuredSearchX = ${Math.round(searchX)}
$configuredSearchY = ${Math.round(searchY)}
$configuredResultX = ${Math.round(resultX)}
$configuredResultY = ${Math.round(resultY)}
$searchOffsetX = ${Math.round(searchOffsetX)}
$searchOffsetY = ${Math.round(searchOffsetY)}
$searchButtonOffsetX = ${Math.round(searchButtonOffsetX)}
$searchButtonOffsetY = ${Math.round(searchButtonOffsetY)}
$resultOffsetX = ${Math.round(resultOffsetX)}
$resultOffsetY = ${Math.round(resultOffsetY)}
$searchRatioX = ${JSON.stringify(searchRatioX)}
$searchRatioY = ${JSON.stringify(searchRatioY)}
$searchButtonRatioX = ${JSON.stringify(searchButtonRatioX)}
$searchButtonRatioY = ${JSON.stringify(searchButtonRatioY)}
$resultRatioX = ${JSON.stringify(resultRatioX)}
$resultRatioY = ${JSON.stringify(resultRatioY)}
$fallbackLeft = ${Math.round(left)}
$fallbackTop = ${Math.round(top)}
$fallbackWidth = ${Math.round(width)}
$fallbackHeight = ${Math.round(height)}
$debugDir = Join-Path (Get-Location) ".boss-vision-debug"
$traceId = Get-Date -Format "yyyyMMdd_HHmmss_fff"
$screenshots = New-Object System.Collections.Generic.List[string]
New-Item -ItemType Directory -Force -Path $debugDir | Out-Null

function Capture-Step([string]$name) {
  try {
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bitmap = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bounds.Size)
    $path = Join-Path $debugDir ("boss_{0}_{1}.png" -f $traceId, $name)
    $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $graphics.Dispose()
    $bitmap.Dispose()
    $screenshots.Add($path) | Out-Null
  } catch {
  }
}

function Click-At([int]$x, [int]$y, [string]$stepName) {
  [JobHubNativeInput]::SetCursorPos($x, $y) | Out-Null
  Start-Sleep -Milliseconds 120
  [JobHubNativeInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 70
  [JobHubNativeInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 180
  Capture-Step $stepName
}

function Show-AssistToast {
  param([string]$Company, [string]$ContactName, [string]$Role, [string]$Summary, [string]$Keyword)
  try {
    $screen = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $form = New-Object System.Windows.Forms.Form
    $form.TopMost = $true
    $form.ShowInTaskbar = $false
    $form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
    $form.StartPosition = "Manual"
    $form.Size = New-Object System.Drawing.Size(380, 150)
    $form.Location = New-Object System.Drawing.Point(($screen.Right - 400), ($screen.Top + 24))
    $form.BackColor = [System.Drawing.Color]::White
    $form.Opacity = 0.96
    $panel = New-Object System.Windows.Forms.Panel
    $panel.Dock = "Fill"
    $panel.Padding = New-Object System.Windows.Forms.Padding(14)
    $form.Controls.Add($panel)
    $label = New-Object System.Windows.Forms.Label
    $label.Dock = "Fill"
    $label.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 10)
    $label.ForeColor = [System.Drawing.Color]::FromArgb(15,23,42)
    $title = (($Company, $ContactName) | Where-Object { $_ } | Select-Object -First 2) -join " · "
    if (-not $title) { $title = "BOSS 会话定位" }
    $nl = [Environment]::NewLine
    $label.Text = "$title$nl$Role$nl搜索：$Keyword$nl$Summary"
    $panel.Controls.Add($label)
    $form.Show()
    [System.Windows.Forms.Application]::DoEvents()
    return $form
  } catch {
    return $null
  }
}

$toast = Show-AssistToast -Company $company -ContactName $contactName -Role $role -Summary $summary -Keyword $keyword
Start-Sleep -Milliseconds ${Math.round(startupDelayMs)}

$shell = New-Object -ComObject WScript.Shell
$activated = $false
foreach ($title in @("BOSS直聘", "Boss", "Edge", "Chrome")) {
  if ($shell.AppActivate($title)) {
    $activated = $true
    Start-Sleep -Milliseconds 350
    break
  }
}

$rect = New-Object JobHubRect
$rectOk = $false
try {
  $hwnd = [JobHubNativeInput]::GetForegroundWindow()
  if ($hwnd -ne [IntPtr]::Zero) {
    $rectOk = [JobHubNativeInput]::GetWindowRect($hwnd, [ref]$rect)
  }
} catch {
  $rectOk = $false
}

$baseLeft = if ($rectOk) { $rect.Left } else { $fallbackLeft }
$baseTop = if ($rectOk) { $rect.Top } else { $fallbackTop }
$windowWidth = if ($rectOk -and $rect.Right -gt $rect.Left) { $rect.Right - $rect.Left } else { $fallbackWidth }
$windowHeight = if ($rectOk -and $rect.Bottom -gt $rect.Top) { $rect.Bottom - $rect.Top } else { $fallbackHeight }
$searchX = if ($configuredSearchX -ge 0) { $configuredSearchX } elseif ($searchOffsetX -ge 0) { $baseLeft + $searchOffsetX } else { $baseLeft + [Math]::Round($windowWidth * $searchRatioX) }
$searchY = if ($configuredSearchY -ge 0) { $configuredSearchY } elseif ($searchOffsetY -ge 0) { $baseTop + $searchOffsetY } else { $baseTop + [Math]::Round($windowHeight * $searchRatioY) }
$searchButtonX = if ($searchButtonOffsetX -ge 0) { $baseLeft + $searchButtonOffsetX } else { $baseLeft + [Math]::Round($windowWidth * $searchButtonRatioX) }
$searchButtonY = if ($searchButtonOffsetY -ge 0) { $baseTop + $searchButtonOffsetY } else { $baseTop + [Math]::Round($windowHeight * $searchButtonRatioY) }
$resultX = if ($configuredResultX -ge 0) { $configuredResultX } elseif ($resultOffsetX -ge 0) { $baseLeft + $resultOffsetX } else { $baseLeft + [Math]::Round($windowWidth * $resultRatioX) }
$resultY = if ($configuredResultY -ge 0) { $configuredResultY } elseif ($resultOffsetY -ge 0) { $baseTop + $resultOffsetY } else { $baseTop + [Math]::Round($windowHeight * $resultRatioY) }
$screenBounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$workingArea = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
Capture-Step "01_window_activated"

$oldClipboard = $null
try { $oldClipboard = Get-Clipboard -Raw } catch { $oldClipboard = $null }
Set-Clipboard -Value $keyword
Start-Sleep -Milliseconds 200

Click-At $searchX $searchY "02_click_search_box"
[System.Windows.Forms.SendKeys]::SendWait("^a")
Start-Sleep -Milliseconds 80
[System.Windows.Forms.SendKeys]::SendWait("{BACKSPACE}")
Start-Sleep -Milliseconds 80
[System.Windows.Forms.SendKeys]::SendWait("^v")
Start-Sleep -Milliseconds 300
Capture-Step "03_after_type_keyword"
[System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
Start-Sleep -Milliseconds 300
Capture-Step "04_press_enter_search"
Start-Sleep -Milliseconds 1200
Capture-Step "05_after_search_results"
$resultClicked = $false
if ($clickFirstResult) {
  Click-At $resultX $resultY "06_click_first_result"
  $resultClicked = $true
  Start-Sleep -Milliseconds 600
  Capture-Step "07_after_result_clicked"
} else {
  Capture-Step "06_search_only"
}

if ($null -ne $oldClipboard) {
  Set-Clipboard -Value $oldClipboard
}
if ($toast) {
  $deadline = (Get-Date).AddSeconds(2)
  while ((Get-Date) -lt $deadline) {
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 100
  }
  $toast.Close()
}

Write-Output (@{
  ok = $true
  manualMode = $true
  devtoolsAvoided = $true
  systemInput = $true
  visualSearched = $true
  resultClicked = $resultClicked
  searchKeyword = $keyword
  clipboardRestored = ($null -ne $oldClipboard)
  windowActivated = $activated
  windowRect = @{ left = $rect.Left; top = $rect.Top; right = $rect.Right; bottom = $rect.Bottom; ok = $rectOk }
  screen = @{
    width = $screenBounds.Width
    height = $screenBounds.Height
    left = $screenBounds.Left
    top = $screenBounds.Top
    workingWidth = $workingArea.Width
    workingHeight = $workingArea.Height
  }
  screenshotDir = $debugDir
  screenshots = $screenshots.ToArray()
  searchPoint = @{ x = $searchX; y = $searchY }
  searchTrigger = "enter_key"
  avoidedClearButtonPoint = @{ x = $searchButtonX; y = $searchButtonY }
  resultPoint = @{ x = $resultX; y = $resultY }
} | ConvertTo-Json -Compress)
`;
  return runPowerShellJson(script, Math.max(16_000, startupDelayMs + 9_000));
}

async function runBossPyGuiChatAssist(context = {}, windowBounds = {}) {
  const scriptPath = join(process.cwd(), "crawler", "boss_desktop_agent.py");
  if (!existsSync(scriptPath)) {
    throw new Error("未找到 crawler/boss_desktop_agent.py");
  }

  const shouldBestEffortSearch = context.bestEffortSearch === true || String(context.bestEffortSearch) === "1";
  const clickFirstResult = context.clickFirstResult === true || String(context.clickFirstResult) === "1";
  const startupDelayMs = Number(process.env.BOSS_MANUAL_STARTUP_DELAY_MS ?? 4500);
  const resultWaitMs = Number(process.env.BOSS_MANUAL_RESULT_WAIT_MS ?? 1200);
  const python = findCrawlerPythonExecutable();
  const args = [
    scriptPath,
    "open-chat",
    "--company",
    String(context.company || ""),
    "--contact-name",
    String(context.contactName || ""),
    "--role",
    String(context.role || ""),
    "--summary",
    String(context.summary || ""),
    "--draft",
    String(context.draft || ""),
    "--window-left",
    String(Math.round(Number(windowBounds.windowLeft ?? 80))),
    "--window-top",
    String(Math.round(Number(windowBounds.windowTop ?? 60))),
    "--window-width",
    String(Math.round(Number(windowBounds.windowWidth ?? 1280))),
    "--window-height",
    String(Math.round(Number(windowBounds.windowHeight ?? 900))),
    "--startup-delay-ms",
    String(Math.max(500, Math.min(startupDelayMs, 15_000))),
    "--result-wait-ms",
    String(Math.max(300, Math.min(resultWaitMs, 8_000))),
    "--debug-dir",
    ".boss-vision-debug",
    ...(shouldBestEffortSearch ? ["--best-effort-search"] : []),
    ...(clickFirstResult ? ["--click-first-result"] : [])
  ];
  const output = await collectProcessOutput(python.command, [...python.argsPrefix, ...args], {
    timeoutMs: Math.max(18_000, startupDelayMs + resultWaitMs + 12_000)
  });
  const merged = `${output.stdout}\n${output.stderr}`.trim();
  const jsonLine = merged
    .split(/\r?\n/)
    .reverse()
    .find((line) => /^\s*\{/.test(line.trim()));
  if (!jsonLine) {
    throw new Error(merged || "PyAutoGUI 桌面辅助未返回 JSON");
  }
  const parsed = JSON.parse(jsonLine);
  return {
    automation: "pyautogui",
    ...parsed,
    stderr: output.stderr ? output.stderr.slice(0, 1200) : undefined
  };
}

async function runBossJobDetailAssist(context = {}) {
  if (process.platform !== "win32") {
    return {
      ok: true,
      automation: "none",
      mode: "job-detail",
      clickedContinue: false,
      draftFilled: false,
      message: "已打开 BOSS 岗位详情；非 Windows 环境不执行 PyAutoGUI。"
    };
  }
  const scriptPath = join(process.cwd(), "crawler", "boss_desktop_agent.py");
  if (!existsSync(scriptPath)) {
    throw new Error("未找到 crawler/boss_desktop_agent.py");
  }
  const startupDelayMs = Number(process.env.BOSS_DETAIL_STARTUP_DELAY_MS ?? 4200);
  const resultWaitMs = Number(process.env.BOSS_DETAIL_RESULT_WAIT_MS ?? 1600);
  const python = findCrawlerPythonExecutable();
  const args = [
    scriptPath,
    "job-detail",
    "--draft",
    String(context.draft || ""),
    "--startup-delay-ms",
    String(Math.max(800, Math.min(startupDelayMs, 15_000))),
    "--result-wait-ms",
    String(Math.max(500, Math.min(resultWaitMs, 8_000))),
    "--debug-dir",
    ".boss-vision-debug"
  ];
  const output = await collectProcessOutput(python.command, [...python.argsPrefix, ...args], {
    timeoutMs: Math.max(16_000, startupDelayMs + resultWaitMs + 10_000)
  });
  const merged = `${output.stdout}\n${output.stderr}`.trim();
  const jsonLine = merged
    .split(/\r?\n/)
    .reverse()
    .find((line) => /^\s*\{/.test(line.trim()));
  if (!jsonLine) {
    throw new Error(merged || "BOSS 岗位详情 PyAutoGUI 辅助未返回 JSON");
  }
  return {
    ...JSON.parse(jsonLine),
    stderr: output.stderr ? output.stderr.slice(0, 1200) : undefined
  };
}

async function runBossPassiveSystemAssist(context = {}) {
  const keyword = bossConversationSearchKeyword(context);
  const company = String(context.company || "").replace(/\s+/g, " ").trim();
  const contactName = String(context.contactName || "").replace(/\s+/g, " ").trim();
  const role = String(context.role || "").replace(/\s+/g, " ").trim();
  const summary = String(context.summary || "").replace(/\s+/g, " ").trim().slice(0, 180);
  const draft = String(context.draft || "").trim();
  const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public struct JobHubRect {
  public int Left;
  public int Top;
  public int Right;
  public int Bottom;
}
public static class JobHubNativeWindow {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out JobHubRect rect);
}
"@
[JobHubNativeWindow]::SetProcessDPIAware() | Out-Null
$ErrorActionPreference = "SilentlyContinue"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$company = ${JSON.stringify(company)}
$contactName = ${JSON.stringify(contactName)}
$role = ${JSON.stringify(role)}
$summary = ${JSON.stringify(summary)}
$keyword = ${JSON.stringify(keyword)}
$hasDraft = ${draft ? "$true" : "$false"}
$keywordCopied = $false
$debugDir = Join-Path (Get-Location) ".boss-vision-debug"
$traceId = Get-Date -Format "yyyyMMdd_HHmmss_fff"
$screenshots = New-Object System.Collections.Generic.List[string]
New-Item -ItemType Directory -Force -Path $debugDir | Out-Null

function Capture-Step([string]$name) {
  try {
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bitmap = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bounds.Size)
    $path = Join-Path $debugDir ("boss_{0}_{1}.png" -f $traceId, $name)
    $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $graphics.Dispose()
    $bitmap.Dispose()
    $screenshots.Add($path) | Out-Null
  } catch {
  }
}

$shell = New-Object -ComObject WScript.Shell
$activated = $false
foreach ($title in @("BOSS直聘", "Boss", "Edge", "Chrome")) {
  if ($shell.AppActivate($title)) {
    $activated = $true
    Start-Sleep -Milliseconds 500
    break
  }
}

$rect = New-Object JobHubRect
$rectOk = $false
try {
  $hwnd = [JobHubNativeWindow]::GetForegroundWindow()
  if ($hwnd -ne [IntPtr]::Zero) {
    $rectOk = [JobHubNativeWindow]::GetWindowRect($hwnd, [ref]$rect)
  }
} catch {
  $rectOk = $false
}

Capture-Step "manual_open_only"

if (-not $hasDraft -and $keyword) {
  try {
    Set-Clipboard -Value $keyword
    $keywordCopied = $true
  } catch {
    $keywordCopied = $false
  }
}

$screen = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form = New-Object System.Windows.Forms.Form
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = "Manual"
$form.Size = New-Object System.Drawing.Size(410, 160)
$form.Location = New-Object System.Drawing.Point(($screen.Right - 430), ($screen.Top + 24))
$form.BackColor = [System.Drawing.Color]::White
$form.Opacity = 0.96
$label = New-Object System.Windows.Forms.Label
$label.Dock = "Fill"
$label.Padding = New-Object System.Windows.Forms.Padding(14)
$label.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 10)
$label.ForeColor = [System.Drawing.Color]::FromArgb(15,23,42)
$title = (($company, $contactName) | Where-Object { $_ } | Select-Object -First 2) -join " · "
if (-not $title) { $title = "BOSS 聊天页已打开" }
$keywordLine = if ($keyword) { "搜索词：$keyword" } else { "搜索词：无可用公司/HR 信息" }
$draftLine = if ($hasDraft) {
  "回复已复制到系统剪切板，请手动粘贴/发送"
} elseif ($keywordCopied) {
  "搜索词已复制到系统剪切板，请手动粘贴到搜索框"
} else {
  "未自动搜索或点击会话"
}
$nl = [Environment]::NewLine
$label.Text = "$title$nl$role$nl$keywordLine$nl$draftLine$nl$summary"
$form.Controls.Add($label)
$form.Show()
$deadline = (Get-Date).AddSeconds(4)
while ((Get-Date) -lt $deadline) {
  [System.Windows.Forms.Application]::DoEvents()
  Start-Sleep -Milliseconds 100
}
$form.Close()

Write-Output (@{
  ok = $true
  manualMode = $true
  devtoolsAvoided = $true
  systemInput = $true
  passiveOpenOnly = $true
  visualSearched = $false
  resultClicked = $false
  searchKeyword = $keyword
  keywordCopied = $keywordCopied
  windowActivated = $activated
  windowRect = @{ left = $rect.Left; top = $rect.Top; right = $rect.Right; bottom = $rect.Bottom; ok = $rectOk }
  screenshotDir = $debugDir
  screenshots = $screenshots.ToArray()
} | ConvertTo-Json -Compress)
`;
  return runPowerShellJson(script, 8_000);
}

async function showBossSystemAssistToast(context = {}) {
  if (process.platform !== "win32") return;
  const company = String(context.company || "").replace(/\s+/g, " ").trim();
  const contactName = String(context.contactName || "").replace(/\s+/g, " ").trim();
  const role = String(context.role || "").replace(/\s+/g, " ").trim();
  const summary = String(context.summary || "").replace(/\s+/g, " ").trim().slice(0, 160);
  const keyword = String(context.keyword || "").replace(/\s+/g, " ").trim();
  const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$screen = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form = New-Object System.Windows.Forms.Form
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = "Manual"
$form.Size = New-Object System.Drawing.Size(380, 150)
$form.Location = New-Object System.Drawing.Point(($screen.Right - 400), ($screen.Top + 24))
$form.BackColor = [System.Drawing.Color]::White
$form.Opacity = 0.96
$label = New-Object System.Windows.Forms.Label
$label.Dock = "Fill"
$label.Padding = New-Object System.Windows.Forms.Padding(14)
$label.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 10)
$title = ((${JSON.stringify(company)}, ${JSON.stringify(contactName)}) | Where-Object { $_ } | Select-Object -First 2) -join " · "
if (-not $title) { $title = "BOSS 会话定位" }
$nl = [Environment]::NewLine
$label.Text = "$title$nl${role}$nl搜索：${keyword}$nl${summary}"
$form.Controls.Add($label)
$form.Show()
$deadline = (Get-Date).AddSeconds(4)
while ((Get-Date) -lt $deadline) {
  [System.Windows.Forms.Application]::DoEvents()
  Start-Sleep -Milliseconds 100
}
$form.Close()
`;
  await runPowerShellJson(`${script}\nWrite-Output (@{ ok = $true } | ConvertTo-Json -Compress)`, 7_000).catch(() => null);
}

async function keepBossCrawlerWarm({ reason }) {
  await ensureBossCrawlerWindow(reason);
  if (shouldRefreshBossCrawlerCache()) {
    await refreshBossCrawlerCache({ reason });
  }
}

async function ensureBossCrawlerWindow(reason, options = {}) {
  const manual = Boolean(options.manual);
  if (!bossMessageMonitorEnabled && !manual) return false;
  if (await isBossCrawlerDebugAvailable()) return true;
  if (bossCrawlerAutoOpenPromise) {
    const existing = await bossCrawlerAutoOpenPromise;
    if (existing || await isBossCrawlerDebugAvailable()) return true;
    if (!manual) return false;
  }
  const now = Date.now();
  if (!manual && now - lastBossCrawlerAutoOpenAt < bossCrawlerAutoOpenBackoffMs) return false;
  lastBossCrawlerAutoOpenAt = now;
  bossCrawlerAutoOpenPromise = (async () => {
    try {
      const result = openBossLoginBrowser({
        minimized: options.minimized ?? !manual,
        autoStarted: !manual,
        skipInitialRefresh: manual,
        initialUrl: bossChatUrl
      });
      const ready = await waitForBossCrawlerDebugAvailable(options.waitMs ?? (manual ? 15_000 : 8_000));
      if (!ready) {
        bossCrawlerCache = {
          ...bossCrawlerCache,
          ok: false,
          errors: [
            manual
              ? "BOSS 专用窗口已发起启动，但调试端口没有稳定连接；如果窗口闪退，请重新打开登录窗口。"
              : "已自动尝试打开 BOSS 专用低频同步窗口，但调试端口暂未连接。"
          ],
          meta: {
            ...(bossCrawlerCache.meta ?? {}),
            strategy: "boss_background_cache",
            cached: true,
            refreshing: false,
            refreshError: "debug_port_not_ready",
            lastReason: reason,
            autoStarted: !manual,
            debugPort: result.debugPort,
            pollMs: bossCrawlerPollMs
          }
        };
        return false;
      }
      bossCrawlerCache = {
        ...bossCrawlerCache,
        errors: [],
        meta: {
          ...(bossCrawlerCache.meta ?? {}),
          strategy: "boss_background_cache",
          cached: true,
          refreshing: false,
          refreshError: "",
          lastReason: reason,
          autoStarted: !manual,
          debugPort: result.debugPort,
          pollMs: bossCrawlerPollMs
        }
      };
      return true;
    } catch (error) {
      bossCrawlerCache = {
        ...bossCrawlerCache,
        ok: false,
        errors: [error instanceof Error ? error.message : String(error)],
        meta: {
          ...(bossCrawlerCache.meta ?? {}),
          strategy: "boss_background_cache",
          cached: true,
          refreshing: false,
          refreshError: "auto_open_failed",
          lastReason: reason,
          pollMs: bossCrawlerPollMs
        }
      };
      return false;
    } finally {
      bossCrawlerAutoOpenPromise = null;
    }
  })();
  return bossCrawlerAutoOpenPromise;
}

async function waitForBossCrawlerDebugAvailable(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isBossCrawlerDebugAvailable()) return true;
    await delay(300);
  }
  return false;
}

function getBossCrawlerCachedResponse() {
  return withBossMonitorMeta({
    ...bossCrawlerCache,
    events: [...(bossCrawlerCache.events ?? [])],
    errors: [...(bossCrawlerCache.errors ?? [])],
    meta: {
      ...(bossCrawlerCache.meta ?? {}),
      cached: true,
      refreshing: Boolean(bossCrawlerRefreshPromise),
      cacheAgeMs: bossCrawlerCache.meta?.refreshedAt
        ? Date.now() - Date.parse(bossCrawlerCache.meta.refreshedAt)
        : null,
      pollMs: bossCrawlerPollMs
    }
  });
}

function withBossMonitorMeta(cache, meta = {}) {
  return {
    ...cache,
    meta: {
      ...(cache.meta ?? {}),
      strategy: cache.meta?.strategy ?? "boss_message_monitor",
      monitorEnabled: bossMessageMonitorEnabled,
      pollMs: bossCrawlerPollMs,
      ...meta
    }
  };
}

function shouldRefreshBossCrawlerCache() {
  if (bossCrawlerRefreshPromise) return false;
  if (!bossCrawlerCache.meta?.refreshedAt) return true;
  return Date.now() - Date.parse(bossCrawlerCache.meta.refreshedAt) > bossCrawlerCacheTtlMs;
}

async function refreshBossCrawlerCache({ reason, force = false }) {
  if (isBossForegroundInteractionActive()) {
    bossCrawlerCache = {
      ...bossCrawlerCache,
      meta: {
        ...(bossCrawlerCache.meta ?? {}),
        strategy: "boss_background_cache",
        cached: true,
        refreshing: false,
        refreshError: "",
        skippedReason: "foreground_interaction_active",
        lastReason: reason,
        foregroundInteractionUntil: new Date(bossForegroundInteractionUntil).toISOString(),
        pollMs: bossCrawlerPollMs
      }
    };
    return getBossCrawlerCachedResponse();
  }
  if (bossCrawlerRefreshPromise) {
    return force ? await bossCrawlerRefreshPromise : getBossCrawlerCachedResponse();
  }

  let debugAvailable = await isBossCrawlerDebugAvailable();
  if (!debugAvailable) {
    await ensureBossCrawlerWindow(reason);
    await delay(1200);
    debugAvailable = await isBossCrawlerDebugAvailable();
  }
  if (!debugAvailable) {
    bossCrawlerCache = {
      ...bossCrawlerCache,
      ok: false,
      errors: [
        bossMessageMonitorEnabled
          ? `未检测到 BOSS 爬虫登录窗口的调试端口 ${bossCrawlerDebugPort}。系统会低频尝试自动打开；如果未弹出，请手动点击“登录 BOSS 账号（爬虫窗口）”。`
          : `未检测到 BOSS 爬虫登录窗口的调试端口 ${bossCrawlerDebugPort}。请先点击“登录 BOSS 账号（爬虫窗口）”，登录后保持窗口打开。`
      ],
      meta: {
        ...(bossCrawlerCache.meta ?? {}),
        strategy: "boss_background_cache",
        cached: true,
        refreshing: false,
        refreshError: "debug_port_unavailable",
        lastReason: reason,
        debugPort: bossCrawlerDebugPort,
        pollMs: bossCrawlerPollMs
      }
    };
    return getBossCrawlerCachedResponse();
  }

  const startedAt = new Date().toISOString();
  bossCrawlerCache = {
    ...bossCrawlerCache,
    meta: {
      ...(bossCrawlerCache.meta ?? {}),
      strategy: "boss_background_cache",
      cached: true,
      refreshing: true,
      refreshStartedAt: startedAt,
      lastReason: reason,
      pollMs: bossCrawlerPollMs
    }
  };

  bossCrawlerRefreshPromise = (async () => {
    try {
      const result = await runBossPythonCrawler({
        url: bossChatUrl,
        timeout: 18,
        maxEvents: 50,
        loginWait: 0
      });
      const refreshedAt = new Date().toISOString();
      const normalizedErrors = Array.isArray(result.errors) && result.errors.length > 0
        ? result.errors
        : result.ok
          ? []
          : ["BOSS 后台窗口已保持活跃，但本轮没有读取到可归一化的聊天消息；请确认窗口已登录并能看到沟通列表。"];
      bossCrawlerCache = {
        ...result,
        ok: result.ok,
        events: Array.isArray(result.events) ? result.events : [],
        errors: normalizedErrors,
        meta: {
          ...(result.meta ?? {}),
          strategy: "boss_background_cache",
          cached: true,
          refreshing: false,
          refreshedAt,
          refreshStartedAt: startedAt,
          refreshError: result.ok ? "" : (normalizedErrors.join("；") || "refresh_failed"),
          lastReason: reason,
          pollMs: bossCrawlerPollMs
        }
      };
    } catch (error) {
      bossCrawlerCache = {
        ...bossCrawlerCache,
        ok: false,
        errors: [error instanceof Error ? error.message : String(error)],
        meta: {
          ...(bossCrawlerCache.meta ?? {}),
          strategy: "boss_background_cache",
          cached: true,
          refreshing: false,
          refreshStartedAt: startedAt,
          refreshError: error instanceof Error ? error.message : String(error),
          lastReason: reason,
          pollMs: bossCrawlerPollMs
        }
      };
    } finally {
      bossCrawlerRefreshPromise = null;
    }
    return getBossCrawlerCachedResponse();
  })();

  return force ? await bossCrawlerRefreshPromise : getBossCrawlerCachedResponse();
}

function markBossForegroundInteraction(reason, durationMs = 60_000) {
  bossForegroundInteractionUntil = Math.max(bossForegroundInteractionUntil, Date.now() + durationMs);
  bossCrawlerCache = {
    ...bossCrawlerCache,
    meta: {
      ...(bossCrawlerCache.meta ?? {}),
      foregroundReason: reason,
      foregroundInteractionUntil: new Date(bossForegroundInteractionUntil).toISOString()
    }
  };
}

function isBossForegroundInteractionActive() {
  return Date.now() < bossForegroundInteractionUntil;
}

function scheduleBossChatForegroundGuard(reason) {
  for (const delayMs of [6_000, 14_000, 30_000]) {
    setTimeout(() => {
      void ensureBossChatForegroundPage(`${reason}_guard_${delayMs}`);
    }, delayMs);
  }
}

async function ensureBossChatForegroundPage(reason) {
  try {
    if (!(await isBossCrawlerDebugAvailable())) return false;
    const page = await openOrFocusDebugPage(bossCrawlerDebugPort, bossChatUrl, {
      sameHost: true,
      interactive: true
    });
    await closeBlankDebugPagesIfBossPageExists(bossCrawlerDebugPort);
    bossCrawlerCache = {
      ...bossCrawlerCache,
      meta: {
        ...(bossCrawlerCache.meta ?? {}),
        lastForegroundGuard: reason,
        foregroundGuardUrl: page.url ?? ""
      }
    };
    return true;
  } catch {
    return false;
  }
}

async function isBossCrawlerDebugAvailable() {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    const response = await fetch(`http://127.0.0.1:${bossCrawlerDebugPort}/json/version`, {
      signal: controller.signal
    });
    clearTimeout(timer);
    return response.ok;
  } catch {
    return false;
  }
}

async function checkBossPythonCrawlerEnv() {
  const envName = process.env.JOBHUB_CRAWLER_CONDA_ENV || "jobhub_crawler";
  const script = "import sys,json,importlib.util; names=['playwright','bs4','lxml','pydantic']; mods={n: bool(importlib.util.find_spec(n)) for n in names}; print(json.dumps({'python':sys.version,'modules':mods},ensure_ascii=False))";
  const python = findCrawlerPythonExecutable();
  const output = await collectProcessOutput(python.command, [...python.argsPrefix, "-c", script], {
    timeoutMs: 20_000
  });
  const jsonLine = output.stdout.trim().split(/\r?\n/).reverse().find((line) => line.trim().startsWith("{"));
  if (!jsonLine) {
    return {
      ok: false,
      env: envName,
      errors: [output.stderr || output.stdout || "未读取到 Python 环境检查输出"],
      meta: { exitCode: output.code }
    };
  }
  const parsed = JSON.parse(jsonLine);
  const modules = parsed.modules ?? {};
  const missing = Object.entries(modules)
    .filter(([, value]) => value !== true)
    .map(([name, value]) => `${name}: ${String(value)}`);
  return {
    ok: missing.length === 0,
    env: envName,
    pythonExecutable: python.command,
    python: parsed.python,
    modules,
    errors: missing,
    meta: { exitCode: output.code }
  };
}

async function checkBossDesktopEnv() {
  const scriptPath = join(process.cwd(), "crawler", "boss_desktop_agent.py");
  if (!existsSync(scriptPath)) {
    return {
      ok: false,
      automation: "pyautogui",
      errors: ["未找到 crawler/boss_desktop_agent.py"]
    };
  }
  const python = findCrawlerPythonExecutable();
  const output = await collectProcessOutput(python.command, [...python.argsPrefix, scriptPath, "check"], {
    timeoutMs: 20_000
  });
  const merged = `${output.stdout}\n${output.stderr}`.trim();
  const jsonLine = merged
    .split(/\r?\n/)
    .reverse()
    .find((line) => /^\s*\{/.test(line.trim()));
  if (!jsonLine) {
    return {
      ok: false,
      automation: "pyautogui",
      errors: [merged || "PyAutoGUI 环境检查未返回 JSON"],
      meta: { exitCode: output.code }
    };
  }
  const parsed = JSON.parse(jsonLine);
  return {
    ok: Boolean(parsed.ok),
    automation: "pyautogui",
    pythonExecutable: python.command,
    pyautoguiAvailable: Boolean(parsed.pyautoguiAvailable),
    pywinautoAvailable: Boolean(parsed.pywinautoAvailable),
    screen: parsed.screen ?? {},
    errors: [
      ...(parsed.ok ? [] : [parsed.error || "pyautogui 不可用"]),
      ...(parsed.pywinautoAvailable ? [] : [`pywinauto 不可用：${parsed.pywinautoError || "未安装"}`])
    ],
    installCommand: "python -m pip install -r crawler/requirements.txt",
    meta: { exitCode: output.code }
  };
}

function findCrawlerPythonExecutable() {
  const envName = process.env.JOBHUB_CRAWLER_CONDA_ENV || "jobhub_crawler";
  const explicit = process.env.JOBHUB_CRAWLER_PYTHON;
  if (explicit && existsSync(explicit)) return { command: explicit, argsPrefix: [] };

  const candidates = [
    `C:\\Anaconda3\\envs\\${envName}\\python.exe`,
    `C:\\Miniconda3\\envs\\${envName}\\python.exe`,
    join(process.env.USERPROFILE ?? "", ".conda", "envs", envName, "python.exe"),
    join(process.env.LOCALAPPDATA ?? "", "conda", "conda", "envs", envName, "python.exe")
  ];
  const found = candidates.find((candidate) => candidate && existsSync(candidate));
  if (found) return { command: found, argsPrefix: [] };

  // Fallback：只有找不到环境 python.exe 时才使用 conda run。
  return { command: "conda", argsPrefix: ["run", "-n", envName, "python"] };
}

function collectProcessOutput(command, args, { timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: process.cwd(),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`进程超时：${command} ${args.join(" ")}`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 0, stdout, stderr });
    });
  });
}

async function runPowerShellJson(script, timeoutMs = 10_000) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const output = await collectProcessOutput(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { timeoutMs }
  );
  const merged = `${output.stdout}\n${output.stderr}`.trim();
  const jsonLine = merged
    .split(/\r?\n/)
    .reverse()
    .find((line) => /^\s*[\[{]/.test(line.trim()));
  if (!jsonLine) {
    throw new Error(merged || "PowerShell 未返回 JSON");
  }
  return JSON.parse(jsonLine);
}

async function tryRenderWithLocalBrowser(target) {
  const browserPath = findBrowserExecutable();
  if (!browserPath) {
    return { ok: false, error: "未找到 Chrome/Edge，无法本地渲染。" };
  }

  try {
    await ensureBrowser(browserPath, target);
  } catch (error) {
    return {
      ok: false,
      error: `启动本地浏览器失败：${error instanceof Error ? error.message : String(error)}`
    };
  }

  // Long-poll: wait up to pollTimeoutMs for user to complete verification
  const pollDeadline = Date.now() + pollTimeoutMs;
  let lastError = "";

  while (Date.now() < pollDeadline) {
    try {
      const pages = await findExistingDebugPages(target);
      if (pages.length === 0) {
        try { pages.push(await openDebugPage(target)); } catch { /* ignore */ }
      }
      if (pages.length === 0) {
        lastError = "等待浏览器页面加载...";
        await delay(pollIntervalMs);
        continue;
      }

      for (const page of pages.slice(0, 3)) {
        try {
          const rendered = await readRenderedPageWithSelectors(page.webSocketDebuggerUrl, { bringToFront: false });

          if (looksLikeJobText(rendered.text) && !detectBlockedPage(rendered.text, rendered.url)) {
            return { ok: true, text: rendered.text, url: rendered.url };
          }

          const stillBlocked = detectBlockedPage(rendered.text, rendered.url);
          if (stillBlocked) {
            lastError = "仍在安全验证页，请在弹出的浏览器窗口中完成验证（可能需要手动滑动/点击）。";
          } else if (rendered.text.length > 300) {
            lastError = `页面已加载 ${rendered.text.length} 字，但尚未识别到 JD 特征，继续等待...`;
          } else {
            lastError = "页面内容较少，等待完整加载...";
          }
        } catch {
          lastError = "读取浏览器页面中...";
        }
      }
    } catch {
      lastError = "等待浏览器就绪...";
    }

    await delay(pollIntervalMs);
  }

  return {
    ok: false,
    error: `等待超时（${pollTimeoutMs / 1000} 秒）：${lastError || "页面未加载出 JD 正文"}。请确认在弹出浏览器中已完成验证并看到了岗位详情页。`
  };
}

async function readUrlWithLocalBrowser(target) {
  const browserPath = findBrowserExecutable();
  if (!browserPath) {
    return { ok: false, error: "未找到 Chrome/Edge，无法读取本地登录会话。" };
  }

  try {
    await ensureBrowser(browserPath, target);
  } catch (error) {
    return {
      ok: false,
      error: `启动本地浏览器失败：${error instanceof Error ? error.message : String(error)}`
    };
  }

  const deadline = Date.now() + 45_000;
  let lastError = "等待页面加载...";
  while (Date.now() < deadline) {
    try {
      let pages = await findExistingDebugPages(target, { sameHost: true });
      if (pages.length === 0) {
        pages = [await openDebugPage(target)];
      }

      for (const page of pages.slice(0, 2)) {
        const rendered = await readRenderedPageWithSelectors(page.webSocketDebuggerUrl, { bringToFront: false });
        const blockedReason = detectBlockedPage(rendered.text, rendered.url);
        if (!blockedReason && rendered.text.length > 80) {
          return { ok: true, text: rendered.text, url: rendered.url, rendered: true };
        }
        lastError = blockedReason || "页面内容较少，等待完整加载或登录完成...";
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await delay(2000);
  }

  return { ok: false, error: lastError };
}

function looksLikeJobText(text) {
  return /岗位职责|职位描述|工作职责|任职要求|职位要求|岗位要求|薪资|经验|学历|公司/.test(text) && text.length > 200;
}

async function listAllDebugPages() {
  const response = await fetch(`http://127.0.0.1:${browserDebugPort}/json/list`, {
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) return [];
  return (await response.json()) ?? [];
}

const BOSS_JOB_SELECTORS = [
  ".job-sec-text",
  ".job-detail-section",
  ".job-detail-box",
  ".job-detail-container",
  ".job-detail",
  ".job-primary",
  ".detail-section",
  "[class*='job-detail']",
  "[class*='job-content']",
  "[class*='job_desc']",
  ".job-card",
  "main",
  "article"
];

const RECRUITING_API_URL_PATTERNS = [
  /zhipin\.com\/.+?(chat|friend|message|boss|geek|job|zpgeek|wapi)/i,
  /nowcoder\.com\/.+?(message|recruit|campus|jobs?)/i,
  /zhaopin\.com\/.+?(message|job|position|apply|resume)/i,
  /51job\.com\/.+?(message|job|apply|im)/i,
  /mokahr\.com\/.+?(apply|candidate|job|message|interview)/i,
  /feishu\.cn\/.+?(hire|recruit|job|candidate|message)/i
];

const RECRUITING_JSON_KEYS = [
  "jobName", "jobTitle", "positionName", "position", "title", "role",
  "companyName", "brandName", "company", "employer", "bossName", "bossTitle",
  "message", "content", "text", "summary", "status", "applyStatus", "interview"
];

async function readRenderedPageWithSelectors(webSocketDebuggerUrl, options = {}) {
  const socket = new WebSocket(webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 1;

  socket.on("message", (data) => {
    try {
      const raw = normalizeWebSocketData(data);
      const message = JSON.parse(raw);
      const callbacks = pending.get(message.id);
      if (!callbacks) return;
      pending.delete(message.id);
      if (message.error) callbacks.reject(new Error(message.error.message));
      else callbacks.resolve(message.result);
    } catch (error) {
      for (const callbacks of pending.values()) callbacks.reject(error);
      pending.clear();
    }
  });

  await withTimeout(new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  }), 5000, "连接浏览器调试端口超时");

  function command(method, params = {}) {
    const id = nextId++;
    socket.send(JSON.stringify({ id, method, params }));
    return withTimeout(
      new Promise((resolve, reject) => pending.set(id, { resolve, reject })),
      8000,
      `${method} 超时`
    );
  }

  try {
    await command("Page.enable");
    if (options.bringToFront !== false) await command("Page.bringToFront");
    await command("Network.enable");
    await command("Runtime.enable");
    await command("DOM.enable");
    // Inject anti-detection: hide webdriver flag
    try {
      await command("Page.addScriptToEvaluateOnNewDocument", {
        source: "Object.defineProperty(navigator,'webdriver',{get:()=>undefined});"
      });
    } catch { /* ignore */ }
  } catch { /* continue */ }

  // Strategy 0: Inspired by DrissionPage listen approach - reuse browser-loaded API resources first.
  try {
    const apiSnapshot = await readRecruitingApiSnapshot(command);
    if (apiSnapshot.text.length > 120) {
      const urlResult = await command("Runtime.evaluate", {
        expression: "({url: location.href})",
        returnByValue: true
      });
      socket.close();
      return {
        text: apiSnapshot.text,
        url: urlResult.result?.value?.url ?? "",
        source: "api",
        apiUrls: apiSnapshot.urls
      };
    }
  } catch { /* fallback to DOM selectors */ }

  // Strategy 1: Try BOSS-specific selectors first
  for (const selector of BOSS_JOB_SELECTORS) {
    try {
      const result = await command("Runtime.evaluate", {
        expression: `(function() {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return null;
          return { selector: ${JSON.stringify(selector)}, text: el.innerText || '', length: (el.innerText || '').length };
        })()`,
        returnByValue: true
      });
      const value = result.result?.value;
      if (value && value.length > 200 && looksLikeJobText(value.text)) {
        const urlResult = await command("Runtime.evaluate", {
          expression: "({url: location.href})",
          returnByValue: true
        });
        socket.close();
        return { text: value.text, url: urlResult.result?.value?.url ?? "" };
      }
    } catch { /* try next selector */ }
  }

  // Strategy 2: Fallback to full body text
  const bodyResult = await command("Runtime.evaluate", {
    expression:
      "({ready: document.readyState, title: document.title, url: location.href, text: document.body ? document.body.innerText : ''})",
    returnByValue: true
  });

  socket.close();
  const bodyValue = bodyResult.result?.value ?? {};
  return { text: String(bodyValue.text ?? ""), url: String(bodyValue.url ?? "") };
}

async function readRecruitingApiSnapshot(command) {
  const result = await command("Runtime.evaluate", {
    expression: `(${pageRecruitingApiSnapshot.toString()})(${JSON.stringify(
      RECRUITING_API_URL_PATTERNS.map((pattern) => pattern.source)
    )}, ${JSON.stringify(RECRUITING_JSON_KEYS)})`,
    awaitPromise: true,
    returnByValue: true
  });
  const value = result.result?.value ?? {};
  return {
    text: String(value.text ?? ""),
    urls: Array.isArray(value.urls) ? value.urls : []
  };
}

async function pageRecruitingApiSnapshot(patternSources, interestingKeys) {
  const patterns = patternSources.map((source) => new RegExp(source, "i"));
  const urls = Array.from(new Set(
    performance
      .getEntriesByType("resource")
      .map((entry) => entry.name)
      .filter((url) => patterns.some((pattern) => pattern.test(url)))
      .slice(-12)
  ));

  const chunks = [];
  for (const url of urls) {
    try {
      const response = await fetch(url, { credentials: "include", cache: "no-store" });
      const contentType = response.headers.get("content-type") || "";
      const raw = await response.text();
      if (!raw || raw.length < 20) continue;
      if (contentType.includes("json") || /^[\[{]/.test(raw.trim())) {
        const data = JSON.parse(raw);
        const flattened = flattenRecruitingJson(data, interestingKeys);
        if (flattened.length > 0) chunks.push(`API：${url}\n${flattened.join("\n")}`);
      } else if (/岗位|职位|公司|面试|笔试|测评|投递|简历|HR|招聘/.test(raw)) {
        chunks.push(`API：${url}\n${raw.replace(/<[^>]+>/g, " ").slice(0, 1500)}`);
      }
    } catch {
      // ignore blocked/cors/expired resources
    }
  }
  return { urls, text: chunks.join("\n\n").slice(0, 6000) };

  function flattenRecruitingJson(value, keys, path = "") {
    const output = [];
    const seen = new Set();
    walk(value, path);
    return output;

    function walk(node, currentPath) {
      if (node == null || output.length >= 120) return;
      if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
        const text = String(node).trim();
        if (!text || text.length > 260) return;
        const key = currentPath.split(".").pop() || "value";
        const interesting = keys.some((item) => key.toLowerCase().includes(item.toLowerCase())) || /岗位|职位|公司|面试|笔试|测评|投递|简历|HR|招聘/.test(text);
        if (!interesting) return;
        const line = `${key}：${text}`;
        if (!seen.has(line)) {
          seen.add(line);
          output.push(line);
        }
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node.slice(0, 30)) walk(item, currentPath);
        return;
      }
      if (typeof node === "object") {
        for (const [key, child] of Object.entries(node)) {
          walk(child, currentPath ? `${currentPath}.${key}` : key);
        }
      }
    }
  }
}

function findBrowserExecutable() {
  // 优先使用环境变量 JD_BROWSER 指定的浏览器（edge / chrome / brave / 或完整路径）
  const envBrowser = (process.env.JD_BROWSER ?? "").trim().toLowerCase();
  if (envBrowser === "edge") {
    const edgePaths = [
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
    ];
    const found = edgePaths.find((p) => existsSync(p));
    if (found) return found;
  }
  if (envBrowser && existsSync(envBrowser)) return envBrowser;

  // 其次使用系统默认 Chromium 浏览器
  const defaultBrowser = findDefaultChromiumBrowser();
  if (defaultBrowser) return defaultBrowser;

  // 最后按优先级查找：Edge 优先
  const candidates = [
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    "C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function findDefaultChromiumBrowser() {
  if (process.platform !== "win32") return "";
  try {
    const userChoice = execFileSync("reg", [
      "query",
      "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice",
      "/v",
      "ProgId"
    ], { encoding: "utf8", windowsHide: true });
    const progId = userChoice.match(/ProgId\s+REG_SZ\s+([^\r\n]+)/)?.[1]?.trim();
    if (!progId) return "";

    const commandKey = `HKCR\\${progId}\\shell\\open\\command`;
    const commandValue = execFileSync("reg", ["query", commandKey, "/ve"], { encoding: "utf8", windowsHide: true });
    const command = commandValue.match(/\(Default\)\s+REG_SZ\s+([^\r\n]+)/)?.[1]?.trim() ?? "";
    const exe = command.match(/^"([^"]+\.exe)"/i)?.[1] ?? command.match(/^([^\s]+\.exe)/i)?.[1] ?? "";
    if (!exe || !existsSync(exe)) return "";
    return /chrome|msedge|brave|chromium/i.test(exe) ? exe : "";
  } catch {
    return "";
  }
}

async function ensureBrowser(browserPath, target, options = {}) {
  if (await isDebugPortReady()) return;
  mkdirSync(browserProfileDir, { recursive: true });
  const interactive = Boolean(options.interactive);
  browserProcess = spawn(
    browserPath,
    [
      `--remote-debugging-port=${browserDebugPort}`,
      `--user-data-dir=${browserProfileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-default-apps",
      "--disable-blink-features=AutomationControlled",
      "--disable-features=TranslateUI,BlinkGenPropertyTrees",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-extensions",
      "--disable-component-extensions-with-background-pages",
      ...(interactive ? [] : ["--start-minimized", "--window-position=-32000,-32000"]),
      "--window-size=1200,900",
      target
    ],
    {
      detached: true,
      stdio: "ignore"
    }
  );
  browserProcess.unref();

  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (await isDebugPortReady()) return;
    await delay(250);
  }
  throw new Error("本地浏览器调试端口启动超时");
}

async function isDebugPortReady() {
  try {
    const response = await fetch(`http://127.0.0.1:${browserDebugPort}/json/version`, {
      signal: AbortSignal.timeout(1500)
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function openOrFocusDebugPage(debugPort, target, options = {}) {
  const pages = await findDebugPagesOnPort(debugPort, target, options);
  const page = pages[0] ?? await openDebugPageOnPort(debugPort, target);
  if (page.webSocketDebuggerUrl && shouldNavigateDebugPage(page.url, target, options)) {
    const navigated = await navigateDebugPageTo(page.webSocketDebuggerUrl, target).catch(() => null);
    if (navigated?.url) page.url = navigated.url;
  }
  if (options.interactive && page.webSocketDebuggerUrl) {
    await bringDebugPageToFront(page.webSocketDebuggerUrl);
  }
  return page;
}

async function closeBlankDebugPagesIfBossPageExists(debugPort) {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) return;
  const pages = await response.json();
  const hasBossPage = pages.some((page) =>
    page.type === "page" && /zhipin\.com\/web\/geek\/chat/i.test(page.url ?? "")
  );
  if (!hasBossPage) return;

  const blankPages = pages.filter((page) =>
    page.type === "page" &&
    page.id &&
    (/^about:blank$/i.test(page.url ?? "") || /^edge:\/\/newtab/i.test(page.url ?? ""))
  );
  for (const page of blankPages.slice(0, 4)) {
    try {
      await fetch(`http://127.0.0.1:${debugPort}/json/close/${encodeURIComponent(page.id)}`, {
        signal: AbortSignal.timeout(2000)
      });
    } catch {
      // Best-effort cleanup only.
    }
  }
}

function shouldNavigateDebugPage(currentUrl, target, options = {}) {
  if (options.forceNavigate) return true;
  if (!currentUrl || /^about:blank$/i.test(currentUrl) || /^edge:\/\/newtab/i.test(currentUrl)) return true;
  try {
    const current = new URL(currentUrl);
    const desired = new URL(target);
    if (options.sameHost) return current.hostname !== desired.hostname;
    return normalizeJobPageKey(current) !== normalizeJobPageKey(desired);
  } catch {
    return true;
  }
}

async function navigateDebugPageTo(webSocketDebuggerUrl, target) {
  const socket = new WebSocket(webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 1;

  socket.on("message", (data) => {
    try {
      const message = JSON.parse(normalizeWebSocketData(data));
      if (!message.id || !pending.has(message.id)) return;
      const callbacks = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) callbacks.reject(new Error(message.error.message || "CDP error"));
      else callbacks.resolve(message.result);
    } catch (error) {
      for (const callbacks of pending.values()) callbacks.reject(error);
      pending.clear();
    }
  });

  await withTimeout(new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  }), 5000, "连接浏览器页面超时");

  function command(method, params = {}) {
    const id = nextId++;
    socket.send(JSON.stringify({ id, method, params }));
    return withTimeout(
      new Promise((resolve, reject) => pending.set(id, { resolve, reject })),
      8000,
      `${method} 超时`
    );
  }

  try {
    await command("Page.enable");
    await command("Runtime.enable");
    await command("Page.navigate", { url: target });
    const deadline = Date.now() + 10_000;
    let latestUrl = target;
    while (Date.now() < deadline) {
      await delay(300);
      const result = await command("Runtime.evaluate", {
        expression: "location.href",
        returnByValue: true
      }).catch(() => null);
      latestUrl = String(result?.result?.value ?? latestUrl);
      if (latestUrl && !/^about:blank$/i.test(latestUrl) && !/^edge:\/\/newtab/i.test(latestUrl)) {
        return { url: latestUrl };
      }
    }
    return { url: latestUrl };
  } finally {
    socket.close();
  }
}

async function findDebugPagesOnPort(debugPort, target, options = {}) {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) return [];
  const pages = await response.json();
  const targetUrl = new URL(target);
  const targetKey = normalizeJobPageKey(targetUrl);
  return pages
    .filter((page) => {
      if (page.type !== "page" || !page.webSocketDebuggerUrl || !page.url) return false;
      try {
        const pageUrl = new URL(page.url);
        if (options.sameHost) return pageUrl.hostname === targetUrl.hostname;
        return normalizeJobPageKey(pageUrl) === targetKey;
      } catch {
        return false;
      }
    })
    .sort((left, right) => pagePriority(right) - pagePriority(left));
}

async function openDebugPageOnPort(debugPort, target) {
  const targetUrl = new URL(target);
  let latestPage = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await delay(1600);
    const response = await fetch(
      `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(target)}`,
      { method: "PUT", signal: AbortSignal.timeout(5000) }
    );
    if (!response.ok) {
      throw new Error(`创建浏览器页面失败：${response.status} ${response.statusText}`);
    }
    const page = await response.json();
    if (!page.webSocketDebuggerUrl) throw new Error("浏览器未返回调试 WebSocket");
    latestPage = page;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const pages = await listDebugPagesOnPort(debugPort).catch(() => []);
      const matched = pages.find((item) => {
        if (item.type !== "page" || !item.webSocketDebuggerUrl || !item.url) return false;
        try {
          const itemUrl = new URL(item.url);
          return itemUrl.hostname === targetUrl.hostname && normalizeJobPageKey(itemUrl) === normalizeJobPageKey(targetUrl);
        } catch {
          return false;
        }
      });
      if (matched) return matched;
      latestPage = pages.find((item) => item.id === page.id) ?? latestPage;
      await delay(500);
    }
  }
  if (!latestPage) throw new Error("创建浏览器页面失败：未返回页面");
  return latestPage;
}

async function listDebugPagesOnPort(debugPort) {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) return [];
  return await response.json();
}

async function bringDebugPageToFront(webSocketDebuggerUrl) {
  const socket = new WebSocket(webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 1;

  socket.on("message", (data) => {
    const message = JSON.parse(data.toString());
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message || "CDP error"));
    else resolve(message.result);
  });

  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });

  async function command(method, params = {}) {
    const id = nextId++;
    socket.send(JSON.stringify({ id, method, params }));
    return withTimeout(
      new Promise((resolve, reject) => pending.set(id, { resolve, reject })),
      5000,
      `${method} 超时`
    );
  }

  try {
    const windowInfo = await command("Browser.getWindowForTarget");
    if (windowInfo?.windowId) {
      await command("Browser.setWindowBounds", {
        windowId: windowInfo.windowId,
        bounds: { windowState: "normal", left: 80, top: 60, width: 1280, height: 900 }
      });
    }
    await command("Page.bringToFront");
  } finally {
    socket.close();
  }
}

async function prepareBossChatPage(webSocketDebuggerUrl, context) {
  return prepareRecruitingSourcePage(webSocketDebuggerUrl, context, "求职聚合定位");
}

async function prepareBossChatAssist(context) {
  let lastError = "";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let page = null;
    try {
      if (attempt > 0) await delay(1200);
      page = await openOrFocusDebugPage(bossCrawlerDebugPort, bossChatUrl, {
        sameHost: true,
        interactive: true
      });
      if (!page.webSocketDebuggerUrl) {
        lastError = "BOSS 页面未返回调试连接";
        continue;
      }
      const overlay = await prepareBossChatPage(page.webSocketDebuggerUrl, context);
      return {
        ...overlay,
        manualMode: true,
        passiveOpenOnly: true,
        visualSearched: false,
        resultClicked: false
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (!/navigated|closed|target|context|Cannot find/i.test(lastError)) break;
    }
  }
  return { ok: false, error: lastError || "BOSS 页面定位助手注入失败" };
}

async function visuallySearchBossConversation(webSocketDebuggerUrl, context) {
  const keyword = bossConversationSearchKeyword(context);
  if (!keyword) return { visualSearched: false, resultClicked: false };

  const socket = new WebSocket(webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 1;

  socket.on("message", (data) => {
    try {
      const message = JSON.parse(normalizeWebSocketData(data));
      if (!message.id || !pending.has(message.id)) return;
      const callbacks = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) callbacks.reject(new Error(message.error.message || "CDP error"));
      else callbacks.resolve(message.result);
    } catch (error) {
      for (const callbacks of pending.values()) callbacks.reject(error);
      pending.clear();
    }
  });

  await withTimeout(new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  }), 5000, "连接 BOSS 视觉自动化端口超时");

  function command(method, params = {}, timeoutMs) {
    const id = nextId++;
    socket.send(JSON.stringify({ id, method, params }));
    const response = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    return withTimeout(
      response,
      timeoutMs ?? (method === "Page.captureScreenshot" ? 12_000 : 8_000),
      `${method} 超时`
    ).finally(() => pending.delete(id));
  }

  try {
    await command("Page.enable");
    await command("Runtime.enable");
    await command("Page.bringToFront");
    await waitForVisualPageReady(command);

    const metrics = await command("Page.getLayoutMetrics").catch(() => null);
    const viewport = metrics?.cssLayoutViewport ?? metrics?.layoutViewport ?? {};
    const width = Number(viewport.clientWidth || 1280);
    const height = Number(viewport.clientHeight || 900);
    const searchX = clamp(Math.round(width * 0.17), 150, 260);
    const searchY = clamp(Math.round(height * 0.11), 82, 125);
    const resultX = searchX;
    const resultY = clamp(searchY + 86, 165, 235);

    const inputMode = await visualFillText(command, searchX, searchY, keyword);
    await delay(1400);
    await command("Page.captureScreenshot", { format: "png", fromSurface: true }, 4_000).catch(() => null);
    const clickMode = await visualClick(command, resultX, resultY);
    await delay(600);
    return {
      visualSearched: true,
      resultClicked: true,
      searchKeyword: keyword,
      inputMode,
      clickMode,
      searchPoint: { x: searchX, y: searchY },
      resultPoint: { x: resultX, y: resultY }
    };
  } finally {
    socket.close();
  }
}

function bossConversationSearchKeyword(context = {}) {
  return [context.contactName, context.company]
    .map((item) => String(item || "").replace(/\s+/g, " ").trim())
    .find((item) => item && !/^(未识别公司|未识别HR|暂无联系人|招聘方|部门主管|招聘要求)$/i.test(item)) || "";
}

async function waitForVisualPageReady(command) {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const urlResult = await command("Runtime.evaluate", {
      expression: "location.href",
      returnByValue: true
    }).catch(() => null);
    const currentUrl = String(urlResult?.result?.value ?? "");
    const screenshot = await command("Page.captureScreenshot", {
      format: "png",
      fromSurface: true
    }).catch(() => null);
    if (/zhipin\.com\/web\/geek\/chat/i.test(currentUrl) && String(screenshot?.data ?? "").length > 20_000) return;
    await delay(500);
  }
}

async function visualClick(command, x, y) {
  const pointClick = await clickElementFromPoint(command, x, y).catch(() => null);
  if (pointClick?.ok) return "js_point";
  try {
    await command("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" }, 1_500);
    await command("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, 1_500);
    await command("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, 1_500);
    return "cdp_input";
  } catch {
    throw new Error(pointClick?.reason || "页面坐标点击失败");
  }
}

async function visualFillText(command, x, y, text) {
  const pointInput = await setEditableTextFromPoint(command, x, y, text).catch(() => null);
  if (pointInput?.ok) return "js_point";
  try {
    const clickMode = await visualClick(command, x, y);
    await chordSelectAll(command);
    await keyPress(command, "Backspace", "Backspace", 8);
    await command("Input.insertText", { text }, 2_500);
    return clickMode === "js_point" ? "hybrid_input" : "cdp_input";
  } catch {
    throw new Error(pointInput?.reason || "搜索框输入失败");
  }
}

async function clickElementFromPoint(command, x, y) {
  const expression = `(() => {
    const x = ${JSON.stringify(x)};
    const y = ${JSON.stringify(y)};
    const raw = document.elementFromPoint(x, y);
    if (!raw) return { ok: false, reason: "坐标处没有页面元素" };
    const target = raw.closest("a,button,input,textarea,[contenteditable='true'],[role='button'],li,[class*='item'],[class*='card'],[class*='chat'],[class*='friend']") || raw;
    if (typeof target.focus === "function") target.focus();
    for (const type of ["mousedown", "mouseup", "click"]) {
      target.dispatchEvent(new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: x,
        clientY: y,
        button: 0,
        buttons: type === "mouseup" || type === "click" ? 0 : 1
      }));
    }
    return {
      ok: true,
      tag: target.tagName,
      className: String(target.className || "").slice(0, 80),
      text: String(target.innerText || target.value || raw.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80)
    };
  })()`;
  const result = await command("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true
  }, 3_000);
  return result?.result?.value;
}

async function setEditableTextFromPoint(command, x, y, text) {
  const expression = `(() => {
    const x = ${JSON.stringify(x)};
    const y = ${JSON.stringify(y)};
    const text = ${JSON.stringify(text)};
    const raw = document.elementFromPoint(x, y);
    const isVisible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 8 && rect.height > 8 && style.visibility !== "hidden" && style.display !== "none";
    };
    const isEditable = (el) => el && (
      el.matches?.("input:not([disabled]),textarea:not([disabled]),[contenteditable='true']")
    );
    let target = raw;
    while (target && target !== document.body && !isEditable(target)) target = target.parentElement;
    if (!isEditable(target)) {
      const scope = raw?.closest?.("[class*='search'],[class*='filter'],[class*='chat'],[class*='side'],aside,header") || document;
      target = Array.from(scope.querySelectorAll("input:not([disabled]),textarea:not([disabled]),[contenteditable='true']"))
        .find(isVisible);
    }
    if (!isEditable(target)) {
      target = Array.from(document.querySelectorAll("input:not([disabled]),textarea:not([disabled]),[contenteditable='true']"))
        .filter(isVisible)
        .find((el) => {
          const rect = el.getBoundingClientRect();
          return rect.left < 460 && rect.top < 180;
        });
    }
    if (!isEditable(target)) return { ok: false, reason: "没有找到可输入的搜索框" };
    target.focus();
    if (target.matches("[contenteditable='true']")) {
      target.textContent = text;
    } else {
      const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(target, text);
      else target.value = text;
    }
    target.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      cancelable: true,
      data: text,
      inputType: "insertText"
    }));
    target.dispatchEvent(new Event("change", { bubbles: true }));
    return {
      ok: true,
      tag: target.tagName,
      className: String(target.className || "").slice(0, 80),
      value: String(target.value || target.textContent || "").slice(0, 80)
    };
  })()`;
  const result = await command("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true
  }, 3_000);
  return result?.result?.value;
}

async function chordSelectAll(command) {
  await command("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Control",
    code: "ControlLeft",
    windowsVirtualKeyCode: 17,
    nativeVirtualKeyCode: 17,
    modifiers: 2
  });
  await command("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "a",
    code: "KeyA",
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
    modifiers: 2
  });
  await command("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "a",
    code: "KeyA",
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
    modifiers: 2
  });
  await command("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Control",
    code: "ControlLeft",
    windowsVirtualKeyCode: 17,
    nativeVirtualKeyCode: 17
  });
}

async function keyPress(command, key, code, windowsVirtualKeyCode) {
  await command("Input.dispatchKeyEvent", {
    type: "keyDown",
    key,
    code,
    windowsVirtualKeyCode,
    nativeVirtualKeyCode: windowsVirtualKeyCode
  });
  await command("Input.dispatchKeyEvent", {
    type: "keyUp",
    key,
    code,
    windowsVirtualKeyCode,
    nativeVirtualKeyCode: windowsVirtualKeyCode
  });
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

async function prepareRecruitingSourcePage(webSocketDebuggerUrl, context, overlayTitle = "招聘来源定位") {
  context = { ...context, overlayTitle };
  const socket = new WebSocket(webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 1;

  socket.on("message", (data) => {
    try {
      const message = JSON.parse(normalizeWebSocketData(data));
      if (!message.id || !pending.has(message.id)) return;
      const callbacks = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) callbacks.reject(new Error(message.error.message || "CDP error"));
      else callbacks.resolve(message.result);
    } catch (error) {
      for (const callbacks of pending.values()) callbacks.reject(error);
      pending.clear();
    }
  });

  await withTimeout(new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  }), 5000, "连接 BOSS 专用窗口超时");

  function command(method, params = {}) {
    const id = nextId++;
    socket.send(JSON.stringify({ id, method, params }));
    return withTimeout(
      new Promise((resolve, reject) => pending.set(id, { resolve, reject })),
      method === "Runtime.evaluate" ? 25_000 : 10_000,
      `${method} 超时`
    );
  }

  try {
    await command("Runtime.enable");
    await command("Page.bringToFront");
    const result = await command("Runtime.evaluate", {
      expression: `(${bossChatAssistScript.toString()})(${JSON.stringify(normalizeBossOpenContext(context))})`,
      awaitPromise: true,
      returnByValue: true
    });
    return result.result?.value ?? { ok: true };
  } finally {
    socket.close();
  }
}

function normalizeBossOpenContext(context = {}) {
  return {
    company: String(context.company ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
    contactName: String(context.contactName ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
    role: String(context.role ?? "").replace(/\s+/g, " ").trim().slice(0, 100),
    summary: String(context.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 260),
    draft: String(context.draft ?? "").trim().slice(0, 1200),
    overlayTitle: String(context.overlayTitle ?? "招聘来源定位").replace(/\s+/g, " ").trim().slice(0, 40)
  };
}

async function bossChatAssistScript(context) {
  renderBossAssistOverlay(context);
  return { ok: true, overlayShown: true };

  const terms = [context.company, context.contactName, context.role]
    .map((item) => String(item || "").replace(/\s+/g, " ").trim())
    .filter((item) => item && !/^(未识别公司|未识别岗位|招聘方|部门主管|招聘要求)$/i.test(item));

  const overlay = renderBossAssistOverlay(context);
  await waitForPageReady();

  let clicked = false;
  let searchFilled = false;
  let draftFilled = false;
  const searchKeyword = bestSearchKeyword();
  const deadline = Date.now() + (context.draft ? 12_000 : 9_000);
  while (Date.now() < deadline) {
    clicked = clicked || clickBestConversationCandidate(terms);
    if (!clicked && !searchFilled && searchKeyword) {
      searchFilled = fillBossSearchBox(searchKeyword);
    }
    if (searchFilled && !clicked) {
      clicked = clickBestConversationCandidate(terms);
    }
    if (context.draft) {
      draftFilled = fillBossDraftInput(context.draft);
    }
    if ((clicked || searchFilled || terms.length === 0) && (!context.draft || draftFilled)) break;
    await sleep(600);
  }

  overlay.dataset.clicked = clicked ? "true" : "false";
  overlay.dataset.draftFilled = draftFilled ? "true" : "false";
  overlay.dataset.searchFilled = searchFilled ? "true" : "false";
  return { ok: true, clicked, searchFilled, draftFilled };

  async function waitForPageReady() {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const text = normalizeText(document.body?.innerText || "");
      const hasEditable = Array.from(document.querySelectorAll("textarea,[contenteditable='true'],input"))
        .some((el) => isVisible(el));
      if (document.readyState === "complete" && (text.length > 80 || hasEditable)) return;
      if (/zhipin\.com/i.test(location.hostname) && /chat|geek/i.test(location.href) && (text.length > 40 || hasEditable)) return;
      await sleep(350);
    }
  }

  function bestSearchKeyword() {
    return [context.contactName, context.company, context.role]
      .map((item) => String(item || "").replace(/\s+/g, " ").trim())
      .find((item) => item && !/^(未识别公司|未识别岗位|招聘方|部门主管|招聘要求)$/i.test(item)) || "";
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function renderBossAssistOverlay(value) {
    const old = document.getElementById("job-hub-boss-assist");
    if (old) old.remove();
    const box = document.createElement("section");
    box.id = "job-hub-boss-assist";
    box.style.cssText = [
      "position:fixed",
      "right:18px",
      "top:18px",
      "z-index:2147483647",
      "width:min(360px,calc(100vw - 36px))",
      "box-sizing:border-box",
      "padding:14px 16px",
      "border:1px solid rgba(15,23,42,.16)",
      "border-radius:10px",
      "background:rgba(255,255,255,.98)",
      "box-shadow:0 18px 48px rgba(15,23,42,.18)",
      "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif",
      "color:#0f172a",
      "line-height:1.45"
    ].join(";");
    const title = `${value.company || "未识别公司"} · ${value.contactName || "未识别HR"}`;
    const role = value.role || "未识别岗位";
    const summary = value.summary || "暂无消息摘要";
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start">
        <div>
          <div style="font-size:12px;color:#64748b;margin-bottom:4px">${escapeHtml(value.overlayTitle || "招聘来源定位")}</div>
          <strong style="display:block;font-size:15px">${escapeHtml(title)}</strong>
        </div>
        <button type="button" aria-label="关闭" style="border:0;background:#e2e8f0;border-radius:6px;padding:2px 7px;cursor:pointer;color:#334155">×</button>
      </div>
      <div style="margin-top:8px;font-size:13px;color:#334155"><b>岗位</b>：${escapeHtml(role)}</div>
      <div style="margin-top:6px;font-size:12px;color:#475569;max-height:86px;overflow:auto">${escapeHtml(summary)}</div>
    `;
    box.querySelector("button")?.addEventListener("click", () => box.remove());
    document.body.appendChild(box);
    return box;
  }

  function clickBestConversationCandidate(searchTerms) {
    if (searchTerms.length === 0) return false;
    const selectors = [
      "[class*='friend']",
      "[class*='chat'] li",
      "[class*='contact']",
      "li",
      "button",
      "a",
      "div"
    ];
    const candidates = Array.from(document.querySelectorAll(selectors.join(",")))
      .filter((el) => isVisible(el) && !el.closest("#job-hub-boss-assist"))
      .map((el) => {
        const text = normalizeText(el.innerText || el.textContent || "");
        if (!text || text.length > 700) return null;
        let score = 0;
        for (const term of searchTerms) {
          if (text.includes(term)) score += term === context.contactName ? 4 : 3;
          const compact = term.replace(/\s+/g, "");
          if (compact && text.replace(/\s+/g, "").includes(compact)) score += 2;
        }
        const rect = el.getBoundingClientRect();
        if (rect.left < window.innerWidth * 0.55) score += 1;
        if (/hr|招聘|面试|简历|沟通|未读|最近消息/i.test(text)) score += 1;
        return score > 0 ? { el, score, text } : null;
      })
      .filter(Boolean)
      .sort((left, right) => right.score - left.score);
    const best = candidates[0];
    if (!best || best.score < 3) return false;
    best.el.scrollIntoView({ block: "center", inline: "nearest" });
    best.el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    best.el.click();
    return true;
  }

  function fillBossSearchBox(keyword) {
    const inputs = Array.from(document.querySelectorAll("input,textarea,[contenteditable='true']"))
      .filter((el) => isVisible(el));
    const search = inputs.find((el) =>
      /搜索|查找|联系人|沟通|职位|公司/i.test(`${el.placeholder || ""} ${el.getAttribute("aria-label") || ""} ${el.className || ""}`)
    ) || inputs.find((el) => {
      const rect = el.getBoundingClientRect();
      return rect.top < window.innerHeight * 0.45;
    });
    if (!search) return false;
    setEditableValue(search, keyword);
    search.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter", code: "Enter" }));
    return true;
  }

  function fillBossDraftInput(draft) {
    const fields = Array.from(document.querySelectorAll("textarea,[contenteditable='true'],div[contenteditable='true'],input[type='text']"))
      .filter((el) => isVisible(el) && !el.closest("#job-hub-boss-assist"))
      .map((el) => {
        const rect = el.getBoundingClientRect();
        const meta = `${el.placeholder || ""} ${el.getAttribute("aria-label") || ""} ${el.className || ""}`;
        let score = 0;
        if (rect.top > window.innerHeight * 0.45) score += 3;
        if (/消息|回复|输入|聊天|沟通|message|reply|chat/i.test(meta)) score += 3;
        if (/搜索|search/i.test(meta)) score -= 6;
        if (el.isContentEditable) score += 1;
        return { el, score, bottom: rect.bottom };
      })
      .sort((left, right) => right.score - left.score || right.bottom - left.bottom);
    const target = fields.find((item) => item.score > 0)?.el;
    if (!target) return false;
    target.scrollIntoView({ block: "center", inline: "nearest" });
    target.focus();
    setEditableValue(target, draft);
    return true;
  }

  function setEditableValue(el, value) {
    if (el.isContentEditable) {
      el.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      selection?.removeAllRanges();
      selection?.addRange(range);
      try {
        document.execCommand("insertText", false, value);
      } catch {
        el.textContent = value;
      }
      if (!normalizeText(el.textContent || "").includes(normalizeText(value).slice(0, 20))) {
        el.textContent = value;
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    el.focus();
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function isVisible(el) {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return rect.width > 8 && rect.height > 8 && style.visibility !== "hidden" && style.display !== "none";
  }

  function normalizeText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function escapeHtml(value) {
    return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
}

async function openDebugPage(target) {
  const response = await fetch(
    `http://127.0.0.1:${browserDebugPort}/json/new?${encodeURIComponent(target)}`,
    { method: "PUT", signal: AbortSignal.timeout(5000) }
  );
  if (!response.ok) {
    throw new Error(`创建浏览器页面失败：${response.status} ${response.statusText}`);
  }
  const page = await response.json();
  if (!page.webSocketDebuggerUrl) throw new Error("浏览器未返回调试 WebSocket");
  return page;
}

async function findExistingDebugPages(target, options = {}) {
  const response = await fetch(`http://127.0.0.1:${browserDebugPort}/json/list`, {
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) return [];

  const pages = await response.json();
  const targetUrl = new URL(target);
  const targetKey = normalizeJobPageKey(targetUrl);

  return pages
    .filter((page) => {
      if (page.type !== "page" || !page.webSocketDebuggerUrl || !page.url) return false;
      try {
        const pageUrl = new URL(page.url);
        if (options.sameHost) return pageUrl.hostname === targetUrl.hostname;
        return normalizeJobPageKey(pageUrl) === targetKey;
      } catch {
        return false;
      }
    })
    .sort((left, right) => pagePriority(right) - pagePriority(left));
}

function normalizeJobPageKey(url) {
  return `${url.hostname}${url.pathname}`;
}

function pagePriority(page) {
  let score = 0;
  if (/招聘|BOSS直聘|实习|校招/.test(page.title ?? "")) score += 10;
  if (/_security_check=/.test(page.url ?? "")) score += 2;
  if (/security\.html/.test(page.url ?? "")) score -= 20;
  return score;
}

async function readRenderedPage(webSocketDebuggerUrl, options = {}) {
  const socket = new WebSocket(webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 1;

  socket.on("message", (data) => {
    try {
      const raw = normalizeWebSocketData(data);
      const message = JSON.parse(raw);
      const callbacks = pending.get(message.id);
      if (!callbacks) return;
      pending.delete(message.id);
      if (message.error) callbacks.reject(new Error(message.error.message));
      else callbacks.resolve(message.result);
    } catch (error) {
      for (const callbacks of pending.values()) {
        callbacks.reject(error);
      }
      pending.clear();
    }
  });

  await withTimeout(new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  }), 5000, "连接浏览器调试端口超时");

  function command(method, params = {}) {
    const id = nextId++;
    socket.send(JSON.stringify({ id, method, params }));
    return withTimeout(
      new Promise((resolve, reject) => pending.set(id, { resolve, reject })),
      5000,
      `${method} 超时`
    );
  }

  try {
    await command("Page.enable");
    if (options.bringToFront !== false) await command("Page.bringToFront");
  } catch {
    // Some targets do not support Page domain; continue with DOM/Runtime reads.
  }

  const deadline = Date.now() + 12000;
  let text = "";
  let url = "";

  while (Date.now() < deadline) {
    try {
      const value = await readPageByRuntime(command);
      text = String(value.text ?? "");
      url = String(value.url ?? "");
      if (value.ready === "complete" && text.length > 200) break;
    } catch {
      const value = await readPageByDom(command);
      text = String(value.text ?? "");
      url = String(value.url ?? "");
      if (text.length > 200) break;
    }
    await delay(500);
  }

  socket.close();
  return { text, url };
}

async function readPageByRuntime(command) {
  await command("Runtime.enable");
  const result = await command("Runtime.evaluate", {
    expression:
      "({ready: document.readyState, title: document.title, url: location.href, text: document.body ? document.body.innerText : ''})",
    returnByValue: true
  });
  return result.result?.value ?? {};
}

async function readPageByDom(command) {
  await command("DOM.enable");
  const documentResult = await command("DOM.getDocument", { depth: -1, pierce: true });
  const nodeId = documentResult.root?.nodeId;
  if (!nodeId) throw new Error("DOM root not found");
  const htmlResult = await command("DOM.getOuterHTML", { nodeId });
  const html = htmlResult.outerHTML ?? "";
  return {
    ready: "complete",
    url: "",
    text: htmlToText(html)
  };
}

function htmlToText(input) {
  return input
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h1|h2|h3|section|article)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeWebSocketData(data) {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  return String(data);
}

function withTimeout(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}
