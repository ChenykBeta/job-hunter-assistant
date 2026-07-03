/**
 * 平台消息同步器
 * 利用本地浏览器 profile 抓取招聘平台收件箱，归一化后汇入统一收件箱。
 */

import { normalizeConnectorPayload } from "../domain/normalization.ts";
import { stableId, isoNow } from "../domain/ids.ts";
import {
  extractCompanyFromText,
  extractRoleFromText,
  extractContactNameFromText,
  isBossSpamText,
  FAKE_COMPANY_NAMES
} from "../domain/mailParser.ts";
import { assessRecruitingMessageQuality } from "../domain/recruitingQuality.ts";
import { assessRecruitingMessageQualityWithAi, extractOpportunityMetaWithAi } from "./llmClient.ts";
import { refineBatchWithDeepRecruitingAnalysis } from "./recruitingDeepAnalysis.ts";
import type {
  AppState, Platform, PlatformAccount, Message, Conversation, Opportunity,
  NormalizedBatch, Reminder
} from "../domain/types.ts";

export interface SyncResult {
  platform: Platform;
  newMessages: number;
  newConversations: number;
  errors: string[];
}

const BUILT_IN_BOSS_ACCOUNT: PlatformAccount = {
  id: "builtin_boss_crawler",
  platform: "boss",
  displayName: "BOSS直聘",
  accountName: "本地低频爬虫",
  localNote: "内置来源：复用 BOSS 专用窗口登录态低频同步聊天消息",
  authMode: "browser_session"
};

/** 各平台消息页 URL 模板 */
const PLATFORM_INBOX_URLS: Record<Platform, string | null> = {
  boss: "https://www.zhipin.com/web/geek/chat",
  nowcoder: "https://www.nowcoder.com/messages",
  // 智联 PC 端没有稳定的 /messages 独立页面，旧地址会返回 Not Found。
  // 先打开智联主站登录态页面，页面顶部的“消息”组件会提示是否有企业消息。
  zhaopin: "https://www.zhaopin.com/?flag=1",
  "51job": "https://i.51job.com/userset/mymessages.php",
  email: null,
  ats: null,
  company_site: null,
  manual: null
};
const BOSS_CHAT_SOURCE_URL = "https://www.zhipin.com/web/geek/chat";

/**
 * 尝试从本地浏览器抓取指定平台的消息页面
 */
async function scrapePlatformPage(platform: Platform): Promise<{ text: string; url: string } | null> {
  const targetUrl = PLATFORM_INBOX_URLS[platform];
  if (!targetUrl) return null;

  try {
    const openPage = await findBestOpenPlatformPage(platform);
    if (openPage) return openPage;

    const activeResp = await fetch(
      `http://127.0.0.1:8787/debug/read-url?url=${encodeURIComponent(targetUrl)}`
    );
    if (activeResp.ok) {
      const activeData = (await activeResp.json()) as { ok: boolean; text?: string; url?: string };
      if (activeData.ok && activeData.text && activeData.text.length > 80) {
        return { text: activeData.text, url: activeData.url ?? targetUrl };
      }
    }

    const fallbackOpenPage = await findBestOpenPlatformPage(platform);
    if (fallbackOpenPage) return fallbackOpenPage;

    const resp = await fetch(
      `http://127.0.0.1:8787/debug/read-current`
    );
    if (!resp.ok) return null;
    const data = (await resp.json()) as { ok: boolean; text?: string; url?: string };
    if (!data.ok || !data.text) return null;

    // 检查返回的 URL 是否是目标平台
    const text = data.text ?? "";
    const url = data.url ?? "";
    const isTargetPlatform = platformHostMatch(platform, url);
    if (!isTargetPlatform && text.length < 200) return null;

    return { text, url };
  } catch {
    return null;
  }
}

interface PythonCrawlerEvent {
  eventId?: string;
  eventType?: string;
  platform?: Platform;
  company?: string;
  role?: string;
  contactName?: string;
  messageBody?: string;
  sourceUrl?: string;
  capturedAt?: string;
}

async function scrapeBossWithPythonCrawler(): Promise<{ batch: NormalizedBatch | null; errors: string[] }> {
  try {
    const cached = await readBossCrawlerResponse("http://127.0.0.1:8787/crawler/boss/messages/status?maxEvents=50", 6_000);
    const response = cached.response;
    const data = cached.data;
    const events = Array.isArray(data.events) ? data.events : [];

    if (!response.ok || events.length === 0) {
      void readBossCrawlerResponse("http://127.0.0.1:8787/crawler/boss/messages/refresh?maxEvents=50", 1_500, "POST").catch(() => null);
      const refreshing = Boolean(data.meta?.refreshing);
      const fallback = refreshing
        ? "BOSS 缓存正在后台刷新；本次同步先不等待，稍后再点同步会直接读取缓存。"
        : "BOSS 缓存暂无消息，已触发后台刷新。请确认 BOSS 专用窗口已登录并保持打开。";
      return { batch: null, errors: data.errors?.length ? data.errors : [fallback] };
    }

    const meaningfulBatches = events
      .filter((event) => event.messageBody?.trim())
      .filter(isMeaningfulBossCrawlerMessage)
      .map((event, index) => bossCrawlerEventToBatch(event, index));
    const linkedBatches = events
      .filter((event) => normalizeBossJobDetailUrl(event.sourceUrl) || normalizeBossJobDetailUrl(event.messageBody))
      .map((event, index) => bossCrawlerEventToBatch(event, index + meaningfulBatches.length));
    const batches = mergeBatchesByMessageId([...meaningfulBatches, ...linkedBatches]);

    if (batches.length === 0) {
      return { batch: null, errors: ["BOSS 缓存里暂时没有带岗位详情链接的可恢复消息。已保留后台刷新，请稍后再试。"] };
    }
    return {
      batch: {
        opportunities: batches.flatMap((batch) => batch.opportunities),
        conversations: batches.flatMap((batch) => batch.conversations),
        messages: batches.flatMap((batch) => batch.messages),
        reminders: batches.flatMap((batch) => batch.reminders)
      },
      errors: []
    };
  } catch (error) {
    return {
      batch: null,
      errors: [error instanceof Error && error.name === "AbortError"
        ? "读取 BOSS 后台缓存超时，请确认本地代理正在运行。"
        : error instanceof Error ? error.message : String(error)]
    };
  }
}

function bossCrawlerEventToBatch(event: PythonCrawlerEvent, index: number): NormalizedBatch {
  const sourceUrl = normalizeBossSourceUrl(event.sourceUrl, event.messageBody);
  const body = ensureBossBodyHasJobLink(event.messageBody ?? "", sourceUrl);
  return normalizeConnectorPayload({
    source: "browser_extension",
    platform: "boss",
    company: event.company,
    role: event.role,
    contactName: event.contactName,
    url: sourceUrl,
    capturedAt: event.capturedAt ?? isoNow(),
    messages: [
      {
        id: event.eventId ?? stableId("boss_py_msg", [sourceUrl, event.company ?? "", event.role ?? "", body.slice(0, 180), String(index)]),
        direction: "inbound",
        sender: event.contactName || event.company || "BOSS直聘",
        body,
        sentAt: event.capturedAt ?? isoNow(),
        sourceUrl
      }
    ]
  });
}

function ensureBossBodyHasJobLink(body: string, sourceUrl: string): string {
  const detailUrl = normalizeBossJobDetailUrl(body) || normalizeBossJobDetailUrl(sourceUrl);
  const trimmed = body.trim();
  if (!detailUrl || normalizeBossJobDetailUrl(trimmed)) return trimmed;
  return `${trimmed}\n岗位链接：${detailUrl}`.trim();
}

function mergeBatchesByMessageId(batches: NormalizedBatch[]): NormalizedBatch[] {
  const merged = new Map<string, NormalizedBatch>();
  for (const batch of batches) {
    const message = batch.messages[0];
    if (!message) continue;
    const previous = merged.get(message.id);
    if (!previous || bossMessageLinkScore(message) >= bossMessageLinkScore(previous.messages[0])) {
      merged.set(message.id, batch);
    }
  }
  return Array.from(merged.values());
}

async function readBossCrawlerResponse(url: string, timeoutMs: number, method = "GET"): Promise<{
  response: Response;
  data: {
      schemaVersion?: number;
      crawlerId?: string;
      ok: boolean;
      events?: PythonCrawlerEvent[];
      errors?: string[];
      meta?: { refreshing?: boolean; refreshedAt?: string; refreshError?: string; [key: string]: unknown };
    }
}> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method, signal: controller.signal });
    const data = (await response.json()) as Awaited<ReturnType<typeof readBossCrawlerResponse>>["data"];
    return { response, data };
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export function isMeaningfulBossCrawlerMessage(event: {
  company?: string;
  role?: string;
  contactName?: string;
  messageBody?: string;
  sourceUrl?: string;
}): boolean {
  const body = String(event.messageBody ?? "").replace(/\s+/g, " ").trim();
  if (!body) return false;
  if (isQuickReplyNoise(body)) return false;
  if (/^(招聘要求|补充材料|打开来源|部门主管|暂无消息|暂无联系人|未识别岗位|未识别公司|立即沟通|投递简历|申请职位)$/i.test(body)) {
    return false;
  }

  const hasContext = [event.company, event.role, event.contactName].some((value) =>
    Boolean(value && !isPlaceholderCrawlerValue(value))
  ) || /zhipin\.com/i.test(event.sourceUrl ?? "");
  const hasChatSignal = /面试|笔试|测评|简历|投递|沟通|聊|方便|感兴趣|合适|不合适|时间|安排|电话|微信|邮箱|薪资|offer|录用|入职|约|发.{0,6}简历|看.{0,6}简历/i.test(body);

  if (hasContext && body.length >= 4) return true;
  if (hasChatSignal && body.length >= 6) return true;

  return assessRecruitingMessageQuality({
    text: body,
    platform: "boss",
    company: event.company,
    role: event.role
  }).valid;
}

function isPlaceholderCrawlerValue(value: string): boolean {
  return /^(未识别公司|未识别岗位|招聘方|公司|岗位|职位|招聘要求|部门主管|消息摘要|打开来源|补充材料)$/i.test(value.trim());
}

function normalizeBossSourceUrl(value?: string, body?: string): string {
  const detailUrl = normalizeBossJobDetailUrl(value) || normalizeBossJobDetailUrl(body);
  if (detailUrl) return detailUrl;
  if (!value || /\/wapi\//i.test(value) || /\/zpgeek\//i.test(value)) return BOSS_CHAT_SOURCE_URL;
  return value;
}

export async function syncBossJobSearch(
  currentState: AppState,
  options: { keyword: string; pages?: number; maxEvents?: number; city?: string }
): Promise<{ state: AppState; newOpportunities: number; errors: string[] }> {
  const keyword = options.keyword.trim();
  if (!keyword) return { state: currentState, newOpportunities: 0, errors: ["请输入职位关键词"] };

  try {
    const params = new URLSearchParams({
      keyword,
      pages: String(Math.max(1, Math.min(options.pages ?? 1, 50))),
      maxEvents: String(Math.max(1, Math.min(options.maxEvents ?? 60, 100))),
      city: options.city ?? "100010000"
    });
    const response = await fetch(`http://[IP]:8787/crawler/boss/jobs?${params.toString()}`);
    const data = (await response.json()) as {
      ok: boolean;
      events?: PythonCrawlerEvent[];
      errors?: string[];
    };
    if (!response.ok || !data.ok || !data.events?.length) {
      return {
        state: currentState,
        newOpportunities: 0,
        errors: data.errors?.length ? data.errors : ["未采集到职位，请确认已在弹出的浏览器中完成登录/验证。"]
      };
    }

    const batches = data.events
      .filter((event) => event.messageBody?.trim())
      .map((event, index) => normalizeConnectorPayload({
        source: "browser_extension",
        platform: "boss",
        company: event.company,
        role: event.role,
        contactName: event.contactName || "BOSS直聘",
        url: event.sourceUrl,
        capturedAt: event.capturedAt ?? isoNow(),
        messages: [
          {
            id: event.eventId ?? stableId("boss_job_msg", [event.sourceUrl ?? "", event.company ?? "", event.role ?? "", String(index)]),
            direction: "system",
            sender: "BOSS职位搜索",
            body: event.messageBody ?? "",
            sentAt: event.capturedAt ?? isoNow(),
            sourceUrl: event.sourceUrl
          }
        ]
      }));

    const incoming = {
      opportunities: batches.flatMap((batch) => batch.opportunities).map((opportunity) => ({
        ...opportunity,
        status: "watching" as const
      })),
      conversations: batches.flatMap((batch) => batch.conversations),
      messages: batches.flatMap((batch) => batch.messages),
      reminders: batches.flatMap((batch) => batch.reminders)
    };
    const existingOpportunityIds = new Set(currentState.opportunities.map((item) => item.id));
    const nextState = {
      ...currentState,
      opportunities: mergeById(currentState.opportunities, incoming.opportunities),
      conversations: mergeById(currentState.conversations, incoming.conversations),
      messages: mergeById(currentState.messages, incoming.messages).sort((a, b) => a.sentAt.localeCompare(b.sentAt)),
      reminders: mergeById(currentState.reminders, incoming.reminders)
    };
    const newOpportunities = incoming.opportunities.filter((item) => !existingOpportunityIds.has(item.id)).length;
    return { state: nextState, newOpportunities, errors: [] };
  } catch (error) {
    return {
      state: currentState,
      newOpportunities: 0,
      errors: [error instanceof Error ? error.message : String(error)]
    };
  }
}

async function findBestOpenPlatformPage(platform: Platform): Promise<{ text: string; url: string } | null> {
  const pagesResp = await fetch("http://127.0.0.1:8787/debug/pages");
  if (!pagesResp.ok) return null;
  const pagesData = (await pagesResp.json()) as {
    ok: boolean;
    pages?: Array<{ url?: string; preview?: string; title?: string }>;
  };
  const candidates = (pagesData.pages ?? [])
    .filter((page) => page.url && platformHostMatch(platform, page.url) && (page.preview?.length ?? 0) > 80)
    .map((page) => ({
      url: page.url ?? "",
      text: page.preview ?? "",
      score: scoreSourcePage(platform, page.url ?? "", `${page.title ?? ""}\n${page.preview ?? ""}`)
    }))
    .sort((left, right) => right.score - left.score);

  const best = candidates.find((page) => page.score >= 3) ?? candidates[0];
  return best ? { text: best.text, url: best.url } : null;
}

function scoreSourcePage(platform: Platform, url: string, text: string): number {
  let score = 0;
  if (/职位描述|岗位职责|任职要求|职位详情|面试|沟通|聊天|HR|简历/i.test(text)) score += 2;
  if (/job_detail|jobdetail|jobs\.|job\?|geek\/job|web\/geek\/job|position|detail|chat|message|talk|im/i.test(url)) score += 4;
  if (/\/web\/chat|\/messages|mymessages|chat/i.test(url)) score += 2;
  if (/security|passport|login|verify|captcha/i.test(url) || /安全验证|登录|验证码|人机验证/i.test(text)) score -= 8;
  if (/首页|推荐|搜索|登录|注册/i.test(text) && !/职位描述|岗位职责|聊天|沟通|面试/i.test(text)) score -= 3;
  if (platform === "zhaopin" && /\?flag=1$|www\.zhaopin\.com\/?$/i.test(url)) score -= 4;
  return score;
}

function platformHostMatch(platform: Platform, url: string): boolean {
  const hosts: Record<string, RegExp> = {
    boss: /zhipin\.com/i,
    nowcoder: /nowcoder\.com/i,
    zhaopin: /zhaopin\.com/i,
    "51job": /51job\.com/i
  };
  return hosts[platform]?.test(url) ?? false;
}

/**
 * 从抓取的页面文本中提取消息
 */
function extractMessagesFromPageText(
  platform: Platform,
  pageText: string,
  pageUrl: string
): NormalizedBatch | null {
  if (platform === "zhaopin" && isZhaopinAppMessageNotice(pageText)) {
    return null;
  }

  // ── BOSS直聘垃圾信息过滤 ──
  if (platform === "boss" && isBossSpamText(pageText)) {
    return null;
  }

  const snapshot = extractFocusedPageSnapshot(pageText);
  if (!snapshot) return null;

  // 快照提取后再做一次验证：如果公司名是虚假占位名且岗位名也是堆砌的，跳过
  if (platform === "boss") {
    const companyLooksFake = FAKE_COMPANY_NAMES.some(fake =>
      snapshot.company === fake || snapshot.company.includes(fake)
    );
    if (companyLooksFake && !snapshot.company.includes("有限公司") && !snapshot.company.includes("科技")) {
      return null;
    }
  }

  return normalizeConnectorPayload({
    source: "browser_extension",
    platform,
    company: snapshot.company || `${platformLabel(platform)}消息`,
    role: snapshot.role || "未识别岗位",
    url: pageUrl,
    contactName: snapshot.contactName || "招聘方",
    capturedAt: isoNow(),
    messages: [
      {
        id: stableId("sync_msg", [platform, pageUrl, snapshot.body.slice(0, 240)]),
        direction: "inbound",
        sender: snapshot.contactName || "招聘方",
        body: snapshot.body,
        sentAt: isoNow(),
        sourceUrl: pageUrl
      }
    ]
  });
}

interface FocusedPageSnapshot {
  company: string;
  role: string;
  contactName: string;
  body: string;
}

export function extractFocusedPageSnapshot(text: string): FocusedPageSnapshot | null {
  const lines = normalizePageLines(text);
  if (lines.length === 0) return null;

  // 将行重新拼接为连续文本，供共享提取函数使用
  const joinedText = lines.join("\n");

  // 1) 岗位提取：优先用共享的 extractRoleFromText（覆盖更多模式）
  const role = extractRoleFromLines(lines) || extractRoleFromText(joinedText);

  // 2) 公司提取：优先用共享的 extractCompanyFromText
  const company = extractCompanyFromLines(lines) || extractCompanyFromText(joinedText);

  // 3) 联系人提取
  const contactName = extractContactNameFromLines(lines) || extractContactNameFromText(joinedText);

  const jdLines = extractJobDescriptionLines(lines);
  const chatLines = extractLikelyMessageLines(lines);
  const apiMessageLines = extractApiMessageLines(lines);
  const contentLines = jdLines.length > 0 ? jdLines : (chatLines.length > 0 ? chatLines : apiMessageLines);

  if (contentLines.length === 0 && !role && !company) return null;

  const sections = [
    role ? `岗位名称：${role}` : "",
    company ? `公司：${company}` : "",
    contactName ? `HR：${contactName}` : "",
    jdLines.length > 0 ? "职位描述：" : "消息摘要：",
    ...contentLines
  ].filter(Boolean);

  const body = sections.join("\n").slice(0, 1600);
  const quality = assessRecruitingMessageQuality({ text: body, company, role });
  if (!quality.valid) return null;

  return {
    company,
    role,
    contactName,
    body
  };
}

function normalizePageLines(text: string): string[] {
  const result: string[] = [];
  for (const raw of text.split(/\r?\n+/)) {
    const line = raw.replace(/[**#]/g, "").replace(/\s+/g, " ").trim();
    if (!line || line.length > 180 || isPageNoiseLine(line)) continue;
    if (result.at(-1) !== line) result.push(line);
  }
  return result.slice(0, 260);
}

function isPageNoiseLine(line: string): boolean {
  return /^(微信扫码分享|举报|分享|收藏|立即沟通|投递简历|申请职位|查看地图|职位福利|公司主页|工商信息|登录|注册|下载APP|扫码|首页|搜索|筛选|推荐|反馈|广告|隐私|协议|查看更多|展开|收起|·|hr|部门主管|招聘要求|补充材料)$/i.test(line) ||
    /刚刚活跃|今日活跃|本周活跃|已读|未读|\d+分钟前活跃/.test(line) ||
    isQuickReplyNoise(line);
}

function isQuickReplyNoise(line: string): boolean {
  return /^(我可以把我的简历发给您看看吗？?|我可以去贵公司面试吗？?|收到！?感谢您在百忙之中抽出时间|对方已同意，您的附件简历已发送给对方|与您进行过沟通的 Boss 都会在左侧列表中显示)$/i.test(line) ||
    /^您好，请问.+还在招吗？?我很感兴趣，希望可以进一步沟通。?$/.test(line);
}

function extractJobDescriptionLines(lines: string[]): string[] {
  const start = lines.findIndex((line) => /职位描述|岗位职责|工作职责|职位详情|任职要求|岗位要求/i.test(line));
  if (start < 0) return [];

  const result: string[] = [];
  for (const line of lines.slice(start, start + 80)) {
    if (result.length > 0 && isLikelyEndOfJobDescription(line)) break;
    if (!isPageNoiseLine(line)) result.push(line);
    if (result.join("\n").length >= 1300) break;
  }
  return result;
}

function isLikelyEndOfJobDescription(line: string): boolean {
  return /^(公司介绍|公司简介|工作地址|相似职位|推荐职位|安全提示|职位发布者|竞争力分析)$/i.test(line) ||
    isContactName(line);
}

function extractLikelyMessageLines(lines: string[]): string[] {
  return lines
    .filter((line) => /message|content|summary|text|面试|测评|笔试|offer|简历|岗位|职位|沟通|方便|时间|材料|C\+\+|Java|Python|React|Linux/i.test(line))
    .slice(-4);
}

function extractApiMessageLines(lines: string[]): string[] {
  return lines
    .filter((line) => /^(message|content|summary|text)[:：]/i.test(line))
    .slice(-4);
}

function extractRoleFromLines(lines: string[]): string {
  // 优先匹配标签格式："岗位名称：XXX"、"职位：XXX"
  const labeled = lines
    .map((line) => line.match(/(?:岗位名称|职位名称|岗位|职位|职务|招聘岗位|Role|jobName|jobTitle|positionName|position|title)[:：\s]+([A-Za-z0-9+#/\u4e00-\u9fa5（）()·.\- ]{2,80})/i)?.[1]?.trim())
    .find((value) => value && !isBadEntity(value));
  if (labeled) return labeled;

  // 匹配 "XXX岗位" / "XXX实习生" / "XXX工程师" 等常见后缀
  const roleSuffix = lines.find((line) =>
    line.length <= 60 &&
    !isBadEntity(line) &&
    /(?:开发|工程师|实习|运营|产品|设计|算法|测试|前端|后端|客户端|架构|数据|运维|安全|经理|专员|总监|主管|助理|顾问|分析师|设计师|架构师|研究员|科学家)(?:岗位|职位)?$/i.test(line)
  );
  if (roleSuffix) return roleSuffix;

  // 匹配包含【】的岗位名
  const bracketed = lines
    .map((line) => line.match(/【\s*([A-Za-z0-9+#/\u4e00-\u9fa5（）()·.\- ]{2,60}(?:实习生|工程师|经理|专员|总监|主管|助理|顾问|分析师|设计师|运营|开发|测试|产品|前端|后端|算法|数据|架构|运维|安全))\s*】/)?.[1]?.trim())
    .find((value) => value && !isBadEntity(value));
  if (bracketed) return bracketed;

  return "";
}

function extractCompanyFromLines(lines: string[]): string {
  // 1) 从 "姓名HR·公司名" 格式解析
  const parsedContact = lines.map(parseContactCompanyLine).find((item) => item.company);
  if (parsedContact?.company) return parsedContact.company;

  // 2) 标签格式："公司：XXX" / "企业：XXX" / "招聘方：XXX"
  const labeled = lines
    .map((line) => line.match(/(?:公司|企业|招聘方|雇主|用人单位|companyName|brandName|company|employer)[:：\s]+([A-Za-z0-9\u4e00-\u9fa5（）()·.\-+ ]{2,50})/i)?.[1]?.trim())
    .find((value) => value && !isBadEntity(value) && !FAKE_COMPANY_NAMES.includes(value));
  if (labeled) return labeled;

  // 3) 【XXX】方括号格式
  const bracketed = lines
    .map((line) => line.match(/【\s*([A-Za-z0-9\u4e00-\u9fa5（）()·.\-+ ]{2,50}(?:招聘|校园|校招|公司|集团|科技|技术|网络|软件|数据))\s*】/)?.[1]?.trim())
    .find((value) => value && !isBadEntity(value) && !FAKE_COMPANY_NAMES.includes(value));
  if (bracketed) return bracketed;

  // 4) "XXX公司" / "XXX有限公司" / "XXX集团" / "XXX科技"
  const suffixMatch = lines.find((line) =>
    /(?:公司|有限公司|集团|科技|网络|软件|技术|信息|数据)$/.test(line) &&
    line.length >= 3 && line.length <= 30 &&
    !isBadEntity(line) &&
    !FAKE_COMPANY_NAMES.some(f => line === f)
  );
  if (suffixMatch) return suffixMatch;

  // 5) 联系人姓名后面的行可能是公司名
  const contactIndex = lines.findIndex(isContactName);
  if (contactIndex >= 0) {
    const afterContact = lines.slice(contactIndex + 1, contactIndex + 5).find((line) =>
      line.length >= 2 && line.length <= 30 && !isPageNoiseLine(line) &&
      !isContactName(line) && !FAKE_COMPANY_NAMES.includes(line)
    );
    if (afterContact) return afterContact;
  }

  return "";
}

function extractContactNameFromLines(lines: string[]): string {
  const parsed = lines.map(parseContactCompanyLine).find((item) => item.contactName);
  if (parsed?.contactName) return parsed.contactName;
  const labeled = lines
    .map((line) => line.match(/(?:bossName|recruiterName|hrName|contactName|联系人|招聘人)[:：\s]+([^\n]{2,20})/i)?.[1]?.trim())
    .find(Boolean);
  if (labeled) return labeled;
  return lines.find(isContactName) ?? "";
}

function parseContactCompanyLine(line: string): { contactName: string; company: string } {
  // "董女士柠檬微趣hr" 格式（姓名+公司名+HR后缀，无分隔符）
  const match0 = line.match(/^([\u4e00-\u9fa5A-Za-z]{1,6}(?:先生|女士|老师))(.+?)\s*(?:HR|hr|人事)$/);
  if (match0) {
    return {
      contactName: match0[1].trim(),
      company: match0[2].replace(/[·・\s]+/g, "").trim()
    };
  }

  // "张经理HR·字节跳动" 格式
  const match1 = line.match(/^([\u4e00-\u9fa5A-Za-z]{1,6}(?:先生|女士|老师|经理|HR|hr|人事))[·・\s]+(.+)$/);
  if (match1) {
    return {
      contactName: match1[1].trim(),
      company: match1[2].replace(/[·・\s]+/g, "").replace(/(HR|hr|人事)$/, "").trim()
    };
  }
  // "张经理 HR" 格式（带空格）
  const match2 = line.match(/^([\u4e00-\u9fa5A-Za-z]{2,6})\s+(HR|hr|人事)\s*[·・\s]?\s*(.+)?$/);
  if (match2) {
    return {
      contactName: `${match2[1]}${match2[2]}`.trim(),
      company: (match2[3] ?? "").replace(/[·・\s]+/g, "").trim()
    };
  }
  // "张经理" 后跟公司名
  const match3 = line.match(/^([\u4e00-\u9fa5A-Za-z]{2,6}(?:经理|HR|hr|人事|主管|招聘官))\s*[·・：:\s]?\s*(.+)$/);
  if (match3) {
    return {
      contactName: match3[1].trim(),
      company: match3[2].replace(/[·・\s]+/g, "").trim()
    };
  }
  return { contactName: "", company: "" };
}

function isBadEntity(value: string): boolean {
  return /^(描述|详情|要求|职责|招聘要求|部门主管|补充材料|消息摘要)$/.test(value.trim());
}

function isContactName(line: string): boolean {
  // "张经理HR" / "李HR" / "王人事" / "刘经理" / "董女士"
  if (/^[\u4e00-\u9fa5A-Za-z]{1,6}(?:经理|HR|hr|人事|主管|招聘官|面试官|先生|女士|老师)$/.test(line)) return true;
  // "张经理 HR" 带空格
  if (/^[\u4e00-\u9fa5A-Za-z]{1,4}\s+(?:HR|hr|人事)$/.test(line)) return true;
  return false;
}

function isZhaopinAppMessageNotice(text: string): boolean {
  return /使用智联APP|扫码下载智联app|企业消息,?别让Ta等太久|不错过每一条企业信息/i.test(text);
}

function platformLabel(p: Platform): string {
  const m: Record<string, string> = {
    boss: "BOSS直聘", nowcoder: "牛客", zhaopin: "智联", "51job": "前程无忧",
    email: "邮件", ats: "ATS", company_site: "官网", manual: "手动"
  };
  return m[p] ?? p;
}

/**
 * 同步所有已配置的平台账号
 */
export async function syncAllPlatforms(
  accounts: PlatformAccount[],
  currentState: AppState
): Promise<{ state: AppState; results: SyncResult[] }> {
  const results: SyncResult[] = [];
  let state = { ...currentState };
  const syncAccounts = ensureBuiltInBossAccount(accounts);

  for (const account of syncAccounts) {
    const result: SyncResult = {
      platform: account.platform,
      newMessages: 0,
      newConversations: 0,
      errors: []
    };

    try {
      if (account.platform === "boss") {
        const { batch: crawlerBatch, errors } = await scrapeBossWithPythonCrawler();
        const refinedCrawlerBatch = crawlerBatch;
        if (refinedCrawlerBatch && refinedCrawlerBatch.messages.length > 0) {
          const existingIds = new Set(state.messages.map((m) => m.id));
          const newMessages = refinedCrawlerBatch.messages.filter((m) => !existingIds.has(m.id));
          const newConversationIds = new Set(
            refinedCrawlerBatch.conversations.filter((c) =>
              !state.conversations.some((ec) => ec.id === c.id)
            ).map((c) => c.id)
          );
          state = markAccountSynced(state, account.id);
          if (newMessages.length > 0) {
            state = {
              ...state,
              opportunities: mergeById(state.opportunities, refinedCrawlerBatch.opportunities),
              conversations: mergeById(state.conversations, refinedCrawlerBatch.conversations),
              messages: mergeById(state.messages, newMessages).sort((a, b) => a.sentAt.localeCompare(b.sentAt)),
              reminders: mergeById(state.reminders, refinedCrawlerBatch.reminders)
            };
            result.newMessages = newMessages.length;
            result.newConversations = newConversationIds.size;
            results.push(result);
            continue;
          }
        }
        if (errors.length > 0) {
          result.errors.push(...errors);
        }
        results.push(result);
        continue;
      }

      const pageData = await scrapePlatformPage(account.platform);
      if (!pageData) {
        result.errors.push("无法读取平台页面，请确认已用本地浏览器登录该平台。");
        results.push(result);
        continue;
      }

      let batch = extractMessagesFromPageText(
        account.platform,
        pageData.text,
        pageData.url
      );

      if (batch) {
        const deepAnalysis = await refineBatchWithDeepRecruitingAnalysis({
          batch,
          text: `${pageData.text}\n\n${batchAnalysisText(batch)}`,
          state,
          platform: account.platform
        });
        if (deepAnalysis.usedAi) {
          batch = deepAnalysis.batch;
        } else {
          batch = await refinePlatformBatchMetaWithAi(batch, pageData.text, state);
          if (batch) {
            batch = await filterPlatformBatchByQuality(batch, pageData.text, state);
          }
        }
      }

      if (!batch || batch.messages.length === 0) {
        result.errors.push(
          account.platform === "zhaopin"
            ? "智联 PC 端当前只提供企业消息提示/APP 引导，未读取到可解析的聊天正文。建议优先绑定 HR 邮件或使用其它支持网页消息的平台。"
            : "页面已读取，但未提取到消息。"
        );
        results.push(result);
        continue;
      }

      // 去重：只保留当前状态中不存在的消息
      const existingIds = new Set(state.messages.map((m) => m.id));
      const newMessages = batch.messages.filter((m) => !existingIds.has(m.id));
      const newConversationIds = new Set(
        batch.conversations.filter((c) =>
          !state.conversations.some((ec) => ec.id === c.id)
        ).map((c) => c.id)
      );

      state = markAccountSynced(state, account.id);

      if (newMessages.length === 0) {
        results.push(result);
        continue;
      }

      // 合并到状态
      const merged = {
        opportunities: batch.opportunities.filter(
          (o) => !state.opportunities.some((eo) => eo.id === o.id)
        ),
        conversations: batch.conversations.filter(
          (c) => newConversationIds.has(c.id)
        ),
        messages: newMessages,
        reminders: batch.reminders.filter(
          (r) => !state.reminders.some((er) => er.id === r.id)
        )
      };

      state = {
        ...state,
        opportunities: [...state.opportunities, ...merged.opportunities],
        conversations: [...state.conversations, ...merged.conversations],
        messages: [...state.messages, ...merged.messages].sort(
          (a, b) => a.sentAt.localeCompare(b.sentAt)
        ),
        reminders: [...state.reminders, ...merged.reminders]
      };

      result.newMessages = merged.messages.length;
      result.newConversations = merged.conversations.length;

    } catch (error) {
      result.errors.push(
        error instanceof Error ? error.message : String(error)
      );
    }

    results.push(result);
  }

  return { state, results };
}

function ensureBuiltInBossAccount(accounts: PlatformAccount[]): PlatformAccount[] {
  return accounts.some((account) => account.platform === "boss")
    ? accounts
    : [BUILT_IN_BOSS_ACCOUNT, ...accounts];
}

function batchAnalysisText(batch: NormalizedBatch): string {
  const opportunity = batch.opportunities[0];
  return [
    `公司：${opportunity?.company ?? ""}`,
    `岗位：${opportunity?.role ?? ""}`,
    ...batch.messages.map((message) => `${message.sender}: ${message.body}`)
  ].join("\n").slice(0, 5000);
}

async function filterPlatformBatchByQuality(
  batch: NormalizedBatch,
  pageText: string,
  state: AppState
): Promise<NormalizedBatch | null> {
  const opportunity = batch.opportunities[0];
  const messageText = batch.messages.map((message) => message.body).join("\n\n");
  const text = `${pageText}\n\n${messageText}`.slice(0, 5000);
  const localQuality = assessRecruitingMessageQuality({
    text,
    platform: opportunity?.platform,
    company: opportunity?.company,
    role: opportunity?.role
  });

  if (!localQuality.valid && !localQuality.requiresAiReview) return null;

  const aiQuality = localQuality.requiresAiReview
    ? await assessRecruitingMessageQualityWithAi({
        settings: state.llmSettings,
        platform: opportunity?.platform ?? "unknown",
        company: opportunity?.company,
        role: opportunity?.role,
        text,
        localQuality
      })
    : null;

  const finalQuality = aiQuality ?? localQuality;
  return finalQuality.valid ? batch : null;
}

async function refinePlatformBatchMetaWithAi(
  batch: NormalizedBatch,
  pageText: string,
  state: AppState
): Promise<NormalizedBatch> {
  const opportunity = batch.opportunities[0];
  if (!opportunity) return batch;
  const needsCompany = !opportunity.company || opportunity.company === "未识别公司" || opportunity.company.endsWith("消息");
  const needsRole = !opportunity.role || opportunity.role === "未识别岗位";

  try {
    const extracted = await extractOpportunityMetaWithAi({
      settings: state.llmSettings,
      currentCompany: opportunity.company,
      currentRole: opportunity.role,
      text: pageText
    });
    if (!extracted) return batch;
    const company = extracted.company || (needsCompany ? opportunity.company : opportunity.company);
    const role = extracted.role || (needsRole ? opportunity.role : opportunity.role);
    return {
      ...batch,
      opportunities: batch.opportunities.map((item) => ({ ...item, company, role }))
    };
  } catch {
    return batch;
  }
}

function markAccountSynced(state: AppState, accountId: string): AppState {
  return {
    ...state,
    platformAccounts: state.platformAccounts.map((account) =>
      account.id === accountId ? { ...account, lastSyncedAt: isoNow() } : account
    )
  };
}

function mergeById<T extends { id: string }>(current: T[], incoming: T[]): T[] {
  const merged = new Map<string, T>();
  for (const item of current) merged.set(item.id, item);
  for (const item of incoming) merged.set(item.id, { ...merged.get(item.id), ...item });
  return Array.from(merged.values());
}

function dedupeBossMessagesPreferJobLinks(messages: Message[]): Message[] {
  const byKey = new Map<string, Message>();
  const passthrough: Message[] = [];

  for (const message of messages) {
    const key = bossMessageSemanticKey(message);
    if (!key) {
      passthrough.push(message);
      continue;
    }
    const previous = byKey.get(key);
    byKey.set(key, previous ? pickBetterBossMessage(previous, message) : message);
  }

  return [...passthrough, ...byKey.values()];
}

function bossMessageSemanticKey(message: Message): string {
  const cleanedBody = stripBossJobLinks(message.body)
    .replace(/未读数[:：]\s*\d+/g, "未读数")
    .replace(/\s+/g, " ")
    .trim();
  if (!/公司[:：]/.test(cleanedBody) || !/岗位[:：]/.test(cleanedBody)) return "";
  const company = lineValue(message.body, "公司");
  const role = lineValue(message.body, "岗位");
  const contact = lineValue(message.body, "联系人") || message.sender;
  const latest = lineValue(message.body, "最近消息") || cleanedBody;
  if (!company || !role || !latest) return "";
  return [
    message.conversationId,
    canonicalDedupeText(company),
    canonicalDedupeText(role),
    canonicalDedupeText(contact),
    canonicalDedupeText(latest)
  ].join("|");
}

function stripBossJobLinks(body: string): string {
  return body
    .split(/\r?\n/)
    .filter((line) => !/^岗位链接[:：]/.test(line.trim()))
    .join("\n")
    .replace(/https?:\/\/(?:[^/\s"'<>）)】]+\.)?zhipin\.com\/job_detail\/[^/\s"'<>）)】]+?\.html(?:\?[A-Za-z0-9._~%=&+\-]*)?/gi, "");
}

function lineValue(body: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = body.match(new RegExp(`^\\s*${escaped}[:：]\\s*(.+?)\\s*$`, "im"));
  return match?.[1]?.trim() ?? "";
}

function canonicalDedupeText(value: string): string {
  return value
    .replace(/[，。；、,.!?！？~\s"'“”‘’·|｜:：-]/g, "")
    .toLowerCase()
    .slice(0, 160);
}

function pickBetterBossMessage(left: Message, right: Message): Message {
  const leftScore = bossMessageLinkScore(left);
  const rightScore = bossMessageLinkScore(right);
  if (rightScore !== leftScore) return rightScore > leftScore ? right : left;
  if (right.body.length !== left.body.length) return right.body.length > left.body.length ? right : left;
  return right.sentAt >= left.sentAt ? right : left;
}

function bossMessageLinkScore(message: Message): number {
  let score = 0;
  if (normalizeBossJobDetailUrl(message.sourceUrl)) score += 8;
  if (normalizeBossJobDetailUrl(message.body)) score += 6;
  if (message.sourceUrl && message.sourceUrl !== BOSS_CHAT_SOURCE_URL) score += 1;
  return score;
}

/**
 * 触发浏览器打开指定平台消息页
 */
export async function openPlatformInbox(platform: Platform): Promise<boolean> {
  const url = PLATFORM_INBOX_URLS[platform];
  if (!url) return false;
  try {
    if (platform === "boss") {
      const resp = await fetch("http://127.0.0.1:8787/crawler/boss/open-chat");
      return resp.ok;
    }
    const resp = await fetch(
      `http://127.0.0.1:8787/debug/open-url?url=${encodeURIComponent(url)}`
    );
    return resp.ok;
  } catch {
    return false;
  }
}

export interface ManagedSourceOpenContext {
  company?: string;
  contactName?: string;
  role?: string;
  summary?: string;
  draftReply?: string;
  bestEffortSearch?: boolean;
  clickFirstResult?: boolean;
}

export async function openManagedSourceUrl(
  url: string,
  platform?: Platform,
  context?: ManagedSourceOpenContext
): Promise<{ ok: boolean; message: string }> {
  try {
    const bossJobDetailUrl = normalizeBossJobDetailUrl(url);
    if (bossJobDetailUrl) {
      const params = new URLSearchParams({ url: bossJobDetailUrl });
      appendTrimmedParam(params, "draft", context?.draftReply, 1200);
      const resp = await fetch(`http://127.0.0.1:8787/crawler/boss/open-user-url?${params.toString()}`);
      const data = (await resp.json().catch(() => ({}))) as { error?: string; assist?: ManagedOpenAssist };
      return {
        ok: resp.ok,
        message: data.error ?? formatBossJobDetailOpenMessage(resp.ok, data.assist)
      };
    }

    if (platform === "boss" || /zhipin\.com/i.test(url)) {
      const params = new URLSearchParams();
      appendTrimmedParam(params, "company", context?.company);
      appendTrimmedParam(params, "contactName", context?.contactName);
      appendTrimmedParam(params, "role", context?.role);
      appendTrimmedParam(params, "summary", context?.summary, 260);
      appendTrimmedParam(params, "draft", context?.draftReply, 1200);
      if (context?.bestEffortSearch) params.set("bestEffortSearch", "1");
      if (context?.clickFirstResult) params.set("clickFirstResult", "1");
      const suffix = params.toString() ? `?${params.toString()}` : "";
      const resp = await fetch(`http://127.0.0.1:8787/crawler/boss/open-chat${suffix}`);
      const data = (await resp.json().catch(() => ({}))) as {
        error?: string;
        assist?: ManagedOpenAssist;
      };
      return {
        ok: resp.ok,
        message: data.error ?? formatManagedOpenMessage({
          ok: resp.ok,
          platformLabel: "BOSS",
          assist: data.assist,
          fallback: "打开 BOSS 专用窗口失败"
        })
      };
    }
    const params = new URLSearchParams({ url });
    appendTrimmedParam(params, "company", context?.company);
    appendTrimmedParam(params, "contactName", context?.contactName);
    appendTrimmedParam(params, "role", context?.role);
    appendTrimmedParam(params, "summary", context?.summary, 260);
    appendTrimmedParam(params, "draft", context?.draftReply, 1200);
    const resp = await fetch(`http://127.0.0.1:8787/debug/open-url?${params.toString()}`);
    const data = (await resp.json().catch(() => ({}))) as {
      error?: string;
      assist?: ManagedOpenAssist;
    };
    return {
      ok: resp.ok,
      message: data.error ?? formatManagedOpenMessage({
        ok: resp.ok,
        platformLabel: "来源",
        assist: data.assist,
        fallback: "打开来源失败"
      })
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

function formatBossJobDetailOpenMessage(ok: boolean, assist?: ManagedOpenAssist): string {
  if (!ok) return "打开BOSS岗位详情失败";
  if (assist?.visualError) {
    return `已打开BOSS岗位详情，但桌面辅助失败：${assist.visualError}`;
  }
  if (assist?.draftFilled) {
    return "已打开BOSS岗位详情，进入沟通并填入回复草稿";
  }
  if (assist?.clickedContinue) {
    return "已打开BOSS岗位详情，并尝试进入继续沟通";
  }
  return "已打开BOSS岗位详情";
}

interface ManagedOpenAssist {
  automation?: string;
  overlayShown?: boolean;
  visualSearched?: boolean;
  resultClicked?: boolean;
  searchKeyword?: string;
  keywordCopied?: boolean;
  manualMode?: boolean;
  passiveOpenOnly?: boolean;
  devtoolsAvoided?: boolean;
  systemInput?: boolean;
  clipboardRestored?: boolean;
  missingDependency?: boolean;
  visualError?: string;
  clickedContinue?: boolean;
  draftFilled?: boolean;
  screenshotDir?: string;
  installCommand?: string;
  matchedResult?: {
    text?: string;
    method?: string;
    confidence?: number;
  } | null;
  resultRecognition?: {
    available?: boolean;
    error?: string;
    elements?: number;
    rows?: number;
  };
}

function formatManagedOpenMessage({
  ok,
  platformLabel,
  assist,
  fallback
}: {
  ok: boolean;
  platformLabel: string;
  assist?: ManagedOpenAssist;
  fallback: string;
}): string {
  if (!ok) return fallback;
  const openLabel = assist?.manualMode && platformLabel === "BOSS" ? "已打开BOSS聊天页" : `已打开${platformLabel}`;
  if (assist?.missingDependency) {
    return `${openLabel}，但 PyAutoGUI 依赖未安装；请执行 ${assist.installCommand ?? "python -m pip install -r crawler/requirements.txt"}`;
  }
  if (assist?.visualError) {
    return `${openLabel}，但桌面辅助失败：${assist.visualError}`;
  }
  if (assist?.visualSearched && !assist.resultClicked && assist.resultRecognition?.available === false) {
    return assist.searchKeyword
      ? `${openLabel}并搜索「${assist.searchKeyword}」，但结果识别不可用：${assist.resultRecognition.error ?? "未能读取结果文本"}`
      : `${openLabel}并搜索，但结果识别不可用`;
  }
  if (assist?.passiveOpenOnly) {
    if (assist.searchKeyword) {
      return assist.keywordCopied
        ? `${openLabel}，未自动点击会话；搜索词「${assist.searchKeyword}」已复制，可手动粘贴定位`
        : `${openLabel}，未自动点击会话；可搜索「${assist.searchKeyword}」定位`;
    }
    return `${openLabel}，未自动搜索或点击会话，请按右上角信息手动定位`;
  }
  if (assist?.resultClicked) {
    return assist.searchKeyword
      ? `${openLabel}并优先搜索 HR「${assist.searchKeyword}」，已命中 HR+公司结果`
      : `${openLabel}并点击匹配会话`;
  }
  if (assist?.visualSearched) {
    return assist.searchKeyword
      ? `${openLabel}并优先搜索 HR「${assist.searchKeyword}」，但未识别到同时包含 HR 和公司的结果，未自动点击`
      : `${openLabel}并执行 PyAutoGUI 搜索，但未识别到匹配结果`;
  }
  return `${openLabel}，请按右上角信息定位`;
}

function appendTrimmedParam(params: URLSearchParams, key: string, value?: unknown, maxLength = 80) {
  if (value == null || typeof value === "boolean") return;
  const normalized = String(value).replace(/\s+/g, " ").trim();
  if (!normalized || normalized === "[object Object]") return;
  if (normalized) params.set(key, normalized.slice(0, maxLength));
}

export function isBossJobDetailUrl(value?: string): boolean {
  return Boolean(normalizeBossJobDetailUrl(value));
}

function normalizeBossJobDetailUrl(value?: string): string {
  if (!value) return "";
  const raw = value.trim().replace(/[，。；、,.!?！？]+$/g, "");
  try {
    const url = new URL(raw);
    if (/(^|\.)zhipin\.com$/i.test(url.hostname) && /^\/job_detail\/[^/]+\.html$/i.test(url.pathname)) {
      return url.toString();
    }
  } catch {
    // Fallback below extracts a clean BOSS job_detail URL from surrounding text.
  }
  const match = raw.match(/https?:\/\/(?:[^/\s"'<>）)】]+\.)?zhipin\.com\/job_detail\/[^/\s"'<>）)】]+?\.html(?:\?[A-Za-z0-9._~%=&+\-]*)?/i);
  return match?.[0] ?? "";
}

export async function openBossLoginWindow(waitSeconds = 300): Promise<{ ok: boolean; message: string }> {
  try {
    void waitSeconds;
    const resp = await fetch("http://[IP]:8787/crawler/boss/open-login-window");
    const data = (await resp.json()) as { ok?: boolean; message?: string; errors?: string[] };
    return {
      ok: resp.ok && data.ok !== false,
      message: data.message ?? data.errors?.join("；") ?? (resp.ok ? "已打开 BOSS 登录窗口" : "打开 BOSS 登录窗口失败")
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function openBossInDefaultBrowser(): Promise<{ ok: boolean; message: string }> {
  try {
    const resp = await fetch("http://[IP]:8787/crawler/boss/open-default");
    const data = (await resp.json()) as { ok?: boolean; error?: string };
    return {
      ok: resp.ok && data.ok !== false,
      message: data.error ?? "已用系统默认 Chromium 浏览器打开 BOSS 登录页"
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
