import {
  ExternalLink,
  Bell,
  BellOff,
  BriefcaseBusiness,
  CheckCircle2,
  Clipboard,
  Download,
  Eye,
  FileText,
  Inbox,
  MessageCircle,
  RefreshCw,
  Save,
  Send,
  Settings,
  Sparkles,
  Trash2,
  Upload
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  inferJdFromOpportunitiesTool,
  inferJdFromUrlTool,
  parseResumeFileTool,
  tailorResumeTool
} from "./agent/resumeTools.ts";
import {
  generateQuickReplyWithAi,
  isLlmConfigured,
  listAvailableModels,
  tailorResumeWithAi
} from "./agent/llmClient.ts";
import { refineBatchWithDeepRecruitingAnalysis } from "./agent/recruitingDeepAnalysis.ts";
import {
  syncAllPlatforms,
  openPlatformInbox,
  openManagedSourceUrl,
  isBossJobDetailUrl,
  syncBossJobSearch,
  openBossLoginWindow,
  type ManagedSourceOpenContext
} from "./agent/platformSync.ts";
import { syncEmailAccounts, type EmailSyncResult } from "./agent/emailSync.ts";
import { parseFactsFromText } from "./domain/assistant.ts";
import { extractCompanyFromText, extractRoleFromText } from "./domain/mailParser.ts";
import { intentLabel } from "./domain/intent.ts";
import { directionLabel } from "./domain/directionClassifier.ts";
import type {
  AppState,
  EmailAccount,
  Conversation,
  Message,
  NormalizedBatch,
  Opportunity,
  Platform,
  PlatformAccount,
  QuickReplyTemplate,
  Reminder,
  ResumeProfile,
  ResumeVersion,
  LlmSettings
} from "./domain/types.ts";
import { createRepository, emptyState, type AppRepository } from "./storage/repository.ts";

type View = "inbox" | "opportunities" | "resume" | "settings";
type InboxTimeRange = "all" | "today" | "7d" | "30d" | "90d";
type NotificationPermissionState = NotificationPermission | "unsupported";

interface BossMonitorDiagnostic {
  ok: boolean;
  eventCount: number;
  linkedEventCount: number;
  errors: string[];
  meta: {
    monitorEnabled?: boolean;
    refreshing?: boolean;
    refreshedAt?: string;
    refreshStartedAt?: string;
    refreshError?: string;
    lastReason?: string;
    debugPort?: number;
    pollMs?: number;
    cdpConnected?: boolean;
    strategy?: string;
    [key: string]: unknown;
  };
  linkedEvents: Array<{
    company: string;
    role: string;
    contactName: string;
    jobUrl: string;
    capturedAt: string;
  }>;
}

const NOTIFICATION_ENABLED_KEY = "job-hub-agent.notifications.enabled";
const INBOX_SOURCE_PLATFORMS: Platform[] = ["boss", "nowcoder", "zhaopin", "51job", "email", "ats", "company_site", "manual"];

const statusLabels: Record<Opportunity["status"], string> = {
  watching: "关注中",
  applied: "已投递",
  in_conversation: "沟通中",
  interview: "面试",
  assessment: "测评/笔试",
  offer: "Offer",
  rejected: "未通过",
  archived: "归档"
};

const platformLabels: Record<string, string> = {
  boss: "BOSS直聘",
  nowcoder: "牛客",
  zhaopin: "智联",
  "51job": "前程无忧",
  email: "邮件",
  ats: "企业 ATS",
  company_site: "企业官网",
  manual: "手动"
};

export default function App() {
  const [repository, setRepository] = useState<AppRepository | null>(null);
  const [state, setState] = useState<AppState>(emptyState);
  const [view, setView] = useState<View>("inbox");
  const [selectedConversationId, setSelectedConversationId] = useState<string>("");
  const [resumeFacts, setResumeFacts] = useState("");
  const [targetRole, setTargetRole] = useState("");
  const [jobDescription, setJobDescription] = useState("");
  const [resumeExtraInstructions, setResumeExtraInstructions] = useState("");
  const [useSystemResumeTemplate, setUseSystemResumeTemplate] = useState(true);
  const [jdUrl, setJdUrl] = useState("");
  const [lastResumeVersion, setLastResumeVersion] = useState<ResumeVersion | null>(null);
  const [highlightUrgentOpportunities, setHighlightUrgentOpportunities] = useState(false);
  const [resumeToolStatus, setResumeToolStatus] = useState("");
  const [resumeHtml, setResumeHtml] = useState("");
  const [resumeDirection, setResumeDirection] = useState("");
  const [resumeTruthStatus, setResumeTruthStatus] = useState("");
  const [avatarDataUrl, setAvatarDataUrl] = useState("");
  const [quickReplyText, setQuickReplyText] = useState("");
  const [quickReplyKeywords, setQuickReplyKeywords] = useState("");
  const [bossJobKeyword, setBossJobKeyword] = useState("大模型开发实习生");
  const [bossMonitorStatus, setBossMonitorStatus] = useState("BOSS 消息监听：等待状态");
  const [bossMonitorDiagnostic, setBossMonitorDiagnostic] = useState<BossMonitorDiagnostic | null>(null);
  const [bossDiagnosticLoading, setBossDiagnosticLoading] = useState(false);
  const [inboxTimeRange, setInboxTimeRange] = useState<InboxTimeRange>("all");
  const [inboxSourcePlatforms, setInboxSourcePlatforms] = useState<Platform[]>(INBOX_SOURCE_PLATFORMS);
  const [emailSyncSummary, setEmailSyncSummary] = useState("");
  const [replyGenerating, setReplyGenerating] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [boardReviewing, setBoardReviewing] = useState(false);
  const [toast, setToast] = useState("");
  const [systemNotificationsEnabled, setSystemNotificationsEnabled] = useState(
    () => window.localStorage.getItem(NOTIFICATION_ENABLED_KEY) === "true"
  );
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermissionState>(
    () => ("Notification" in window ? Notification.permission : "unsupported")
  );
  const notifiedReminderIds = useRef(new Set<string>());
  const latestStateRef = useRef<AppState>(emptyState);
  const autoSyncingRef = useRef(false);

  useEffect(() => {
    latestStateRef.current = state;
  }, [state]);

  useEffect(() => {
    createRepository().then(async (repo) => {
      const loaded = await repo.load();
      const sanitized = {
        ...loaded,
        draftReplies: [],
        quickReplyTemplates: loaded.quickReplyTemplates ?? []
      };
      setState(sanitized);
      setSelectedConversationId(sanitized.conversations[0]?.id ?? "");
      setResumeFacts(sanitized.resumeProfiles[0]?.baseFacts.map((fact) => fact.text).join("\n") ?? "");
      if (loaded.draftReplies.length > 0) {
        await repo.save(sanitized);
      }
      setRepository(repo);
    });
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!canShowSystemNotification(systemNotificationsEnabled)) return;
      const due = state.reminders.filter(
        (reminder) =>
          !reminder.done &&
          new Date(reminder.dueAt).getTime() <= Date.now() &&
          !notifiedReminderIds.current.has(reminder.id)
      );
      for (const reminder of due) {
        notifiedReminderIds.current.add(reminder.id);
        new Notification("求职待办提醒", { body: reminder.title });
      }
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [state.reminders, systemNotificationsEnabled]);

  useEffect(() => {
    if (!repository) return;
    const runAutoSync = async () => {
      if (autoSyncingRef.current) return;
      autoSyncingRef.current = true;
      try {
        const current = latestStateRef.current;
        const [platformSync, emailSync] = await Promise.all([
          syncAllPlatforms(current.platformAccounts, current),
          current.emailAccounts.length > 0
            ? syncEmailAccounts(current.emailAccounts, current)
            : Promise.resolve({ state: current, results: [] })
        ]);
        const newState = mergeSyncedStates(current, platformSync.state, emailSync.state);
        const emailSummary = formatEmailSyncSummary(emailSync.results);
        if (emailSummary) setEmailSyncSummary(emailSummary);
        const totalNew = [
          ...platformSync.results,
          ...emailSync.results
        ].reduce((sum, result) => sum + result.newMessages, 0);
        const hasSuccessfulSync = [...platformSync.results, ...emailSync.results].some((result) => result.errors.length === 0);
        if (hasSuccessfulSync) {
          setState(newState);
          latestStateRef.current = newState;
          await repository.save(newState);
        }
        if (totalNew > 0) {
          setResumeToolStatus(`自动同步完成：${totalNew} 条新消息已汇入统一收件箱`);
          notify(`自动同步：${totalNew} 条新消息`);
          if (canShowSystemNotification(systemNotificationsEnabled)) {
            new Notification("求职消息同步", { body: `${totalNew} 条新消息已汇入统一收件箱` });
          }
        }
      } finally {
        autoSyncingRef.current = false;
      }
    };
    void runAutoSync();
    const timer = window.setInterval(runAutoSync, 60_000);
    return () => window.clearInterval(timer);
  }, [repository, systemNotificationsEnabled]);

  const opportunitiesById = useMemo(
    () => new Map(state.opportunities.map((opportunity) => [opportunity.id, opportunity])),
    [state.opportunities]
  );
  const conversationsById = useMemo(
    () => new Map(state.conversations.map((conversation) => [conversation.id, conversation])),
    [state.conversations]
  );
  const displayMessages = useMemo(
    () => hideDuplicateBossMessages(state.messages, conversationsById),
    [state.messages, conversationsById]
  );
  const inboxSourceCounts = useMemo(
    () => countInboxSourceMessages(displayMessages, conversationsById, inboxTimeRange, INBOX_SOURCE_PLATFORMS),
    [displayMessages, conversationsById, inboxTimeRange]
  );
  const filteredMessages = useMemo(
    () => filterMessagesByTimeRange(displayMessages, inboxTimeRange)
      .filter((message) => {
        const conversation = conversationsById.get(message.conversationId);
        return conversation ? matchesInboxSourceFilter(conversation, message, inboxSourcePlatforms) : false;
      }),
    [displayMessages, inboxTimeRange, conversationsById, inboxSourcePlatforms]
  );
  const filteredConversationIds = useMemo(
    () => new Set(filteredMessages.map((message) => message.conversationId)),
    [filteredMessages]
  );
  const messagesByConversation = useMemo(() => {
    const map = new Map<string, AppState["messages"]>();
    for (const message of filteredMessages) {
      map.set(message.conversationId, [...(map.get(message.conversationId) ?? []), message]);
    }
    return map;
  }, [filteredMessages]);
  const filteredConversations = useMemo(
    () => state.conversations.filter((conversation) =>
      filteredConversationIds.has(conversation.id) &&
      (messagesByConversation.get(conversation.id)?.length ?? 0) > 0
    ),
    [state.conversations, messagesByConversation, filteredConversationIds]
  );
  const selectedConversation =
    filteredConversations.find((conversation) => conversation.id === selectedConversationId) ??
    filteredConversations[0];
  const selectedOpportunity = selectedConversation
    ? opportunitiesById.get(selectedConversation.opportunityId)
    : undefined;
  const selectedMessages = selectedConversation
    ? messagesByConversation.get(selectedConversation.id) ?? []
    : [];
  const stats = getStats(state);

  async function persist(next: AppState) {
    setState(next);
    await repository?.save(next);
  }

  async function sendQuickReply() {
    if (!selectedConversation || !quickReplyText.trim()) return;
    await openConversationSource(quickReplyText.trim());
  }

  async function reviewBoardWithAi() {
    if (!isLlmConfigured(state.llmSettings)) {
      notify("请先在设置里启用模型 API，并填写 Base URL、API Key 和模型");
      return;
    }
    if (state.conversations.length === 0) {
      notify("当前没有可复核的消息");
      return;
    }

    setBoardReviewing(true);
    try {
      let nextState = state;
      let reviewed = 0;
      let updated = 0;
      let removed = 0;

      for (const originalConversation of state.conversations) {
        const conversation = nextState.conversations.find((item) => item.id === originalConversation.id);
        if (!conversation) continue;
        const opportunity = nextState.opportunities.find((item) => item.id === conversation.opportunityId);
        const messages = nextState.messages.filter((message) => message.conversationId === conversation.id);
        if (!opportunity || messages.length === 0) continue;

        const batch: NormalizedBatch = {
          opportunities: [opportunity],
          conversations: [conversation],
          messages,
          reminders: nextState.reminders.filter((reminder) =>
            reminder.sourceId === conversation.id ||
            reminder.sourceId === opportunity.id ||
            messages.some((message) => message.id === reminder.sourceId)
          )
        };
        const result = await refineBatchWithDeepRecruitingAnalysis({
          batch,
          text: existingConversationAnalysisText(opportunity, conversation, messages),
          state: nextState,
          platform: conversation.platform
        });
        if (!result.usedAi) continue;

        reviewed += 1;
        if (!result.batch) {
          nextState = removeConversationFromState(nextState, conversation.id);
          removed += 1;
          continue;
        }
        nextState = replaceReviewedBatch(nextState, result.batch);
        updated += 1;
      }

      await persist(nextState);
      notify(`AI复核完成：复核 ${reviewed} 条，更新 ${updated} 条，移除无效 ${removed} 条`);
    } catch (error) {
      notify(`AI复核失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBoardReviewing(false);
    }
  }

  async function generateQuickReply() {
    if (!selectedConversation) return;
    if (!quickReplyKeywords.trim()) {
      notify("请先输入回复关键词");
      return;
    }
    setReplyGenerating(true);
    try {
      const body = await generateQuickReplyWithAi({
        settings: state.llmSettings,
        conversation: selectedConversation,
        opportunity: selectedOpportunity,
        messages: selectedMessages,
        keywords: quickReplyKeywords
      });
      setQuickReplyText(body);
      notify("已生成快捷回复，请确认后手动发送");
    } catch (error) {
      notify(error instanceof Error ? error.message : "AI 生成失败");
    } finally {
      setReplyGenerating(false);
    }
  }

  async function saveQuickReplyTemplate() {
    const body = quickReplyText.trim();
    if (!body) {
      notify("请先输入要保存的回复内容");
      return;
    }
    const title = window.prompt("给这条常用回复起个名字", body.slice(0, 18));
    if (!title?.trim()) return;
    const now = new Date().toISOString();
    const template: QuickReplyTemplate = {
      id: `qr_${Date.now().toString(36)}`,
      title: title.trim(),
      body,
      createdAt: now,
      updatedAt: now
    };
    await persist({ ...state, quickReplyTemplates: [template, ...state.quickReplyTemplates].slice(0, 20) });
    notify("已保存常用回复");
  }

  async function removeQuickReplyTemplate(templateId: string) {
    await persist({
      ...state,
      quickReplyTemplates: state.quickReplyTemplates.filter((template) => template.id !== templateId)
    });
    notify("已删除常用回复");
  }

  async function openConversationSource(draftReplyInput?: unknown): Promise<boolean> {
    const draftReply = typeof draftReplyInput === "string"
      ? draftReplyInput.trim() || undefined
      : quickReplyText.trim() || undefined;
    const clipboardCopied = draftReply ? await copyTextToClipboard(draftReply) : false;
    const sourceChoice = selectConversationSource(selectedMessages, selectedOpportunity);
    const url = sourceChoice.url;
    if (!url) {
      notify(sourceChoice.isEmail ? "这封历史邮件没有可跳转链接，请在邮箱中搜索发件人或主题" : "当前会话没有可跳转链接");
      return false;
    }
    if (sourceChoice.isEmail) {
      const result = await openEmailInNewOutlook(
        sourceChoice.message?.sender ?? "",
        sourceChoice.message?.body ?? "",
        draftReply,
        selectedConversation?.contactName
      );
      if (!result.ok && url) {
        window.open(url, "_blank", "noopener,noreferrer");
      }
      notify(clipboardCopied ? "已打开新 Outlook，回复已复制到剪切板" : "已打开新 Outlook");
      return true;
    }
    const result = await openManagedSourceUrl(
      url,
      selectedConversation?.platform,
      buildManagedSourceContext(draftReply)
    );
    notify(clipboardCopied ? `${result.message}；回复已复制到系统剪切板` : result.message);
    return result.ok;
  }

  async function copyTextToClipboard(text: string): Promise<boolean> {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fallback below handles older/insecure browser contexts.
    }
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.select();
    const copied = document.execCommand("copy");
    textarea.remove();
    return copied;
  }

  function buildManagedSourceContext(draftReply?: string): ManagedSourceOpenContext {
    const latestInbound = [...selectedMessages].reverse().find((message) => message.direction === "inbound");
    return {
      company: selectedOpportunity?.company,
      contactName: selectedConversation?.contactName,
      role: selectedOpportunity?.role,
      summary: latestInbound?.body,
      draftReply,
      bestEffortSearch: selectedConversation?.platform === "boss",
      clickFirstResult: selectedConversation?.platform === "boss"
    };
  }

  async function openEmailInNewOutlook(
    sender: string,
    body: string,
    draftReply: string | undefined,
    contactName?: string
  ): Promise<{ ok: boolean; message: string }> {
    try {
      const resp = await fetch("http://127.0.0.1:8787/email/launch-outlook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sender,
          contactName,
          subject: extractEmailSubject({ sender, body } as Message),
          draft: draftReply ?? ""
        })
      });
      const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; message?: string };
      return {
        ok: Boolean(data.ok),
        message: data.message ?? (data.ok ? "已打开新 Outlook" : "无法打开新 Outlook")
      };
    } catch {
      return { ok: false, message: "无法连接本地代理" };
    }
  }

  async function clearInboxMessages() {
    if (
      state.conversations.length === 0 &&
      state.messages.length === 0 &&
      state.opportunities.length === 0 &&
      state.reminders.length === 0
    ) {
      notify("消息数据已经是空的");
      return;
    }
    const confirmed = window.confirm("确定一键清除所有消息、会话、岗位和消息提醒吗？账号绑定、模型设置和简历资料不会删除。");
    if (!confirmed) return;
    const next = {
      ...state,
      opportunities: [],
      conversations: [],
      messages: [],
      reminders: [],
      draftReplies: []
    };
    setSelectedConversationId("");
    await persist(next);
    notify("已清除所有消息数据");
  }

  async function deleteInboxMessage(messageId: string) {
    const target = state.messages.find((message) => message.id === messageId);
    if (!target) return;
    const confirmed = window.confirm("确定删除这条消息吗？");
    if (!confirmed) return;

    const remainingMessages = state.messages.filter((message) => message.id !== messageId);
    const conversationIdsWithMessages = new Set(remainingMessages.map((message) => message.conversationId));
    const remainingConversations = state.conversations.filter((conversation) =>
      conversationIdsWithMessages.has(conversation.id)
    ).map((conversation) => {
      const messages = remainingMessages.filter((message) => message.conversationId === conversation.id);
      const latest = messages.at(-1);
      return {
        ...conversation,
        unreadCount: messages.filter((message) => message.direction === "inbound").length,
        lastMessageAt: latest?.sentAt ?? conversation.lastMessageAt
      };
    });
    const opportunityIdsWithConversations = new Set(remainingConversations.map((conversation) => conversation.opportunityId));
    const remainingOpportunities = state.opportunities.filter((opportunity) =>
      opportunityIdsWithConversations.has(opportunity.id)
    );
    const nextSelectedConversationId = remainingConversations.some((conversation) => conversation.id === selectedConversationId)
      ? selectedConversationId
      : remainingConversations[0]?.id ?? "";

    const next = {
      ...state,
      opportunities: remainingOpportunities,
      conversations: remainingConversations,
      messages: remainingMessages,
      reminders: state.reminders.filter((reminder) => reminder.sourceId !== messageId),
      draftReplies: state.draftReplies.filter((reply) => reply.conversationId !== target.conversationId)
    };
    setSelectedConversationId(nextSelectedConversationId);
    await persist(next);
    notify("已删除消息");
  }

  async function syncPlatforms() {
    setSyncing(true);
    setResumeToolStatus("正在并行同步招聘平台和邮箱消息...");
    try {
      const [platformSync, emailSync] = await Promise.all([
        syncAllPlatforms(state.platformAccounts, state),
        state.emailAccounts.length > 0
          ? syncEmailAccounts(state.emailAccounts, state)
          : Promise.resolve({ state, results: [] })
      ]);
      const newState = mergeSyncedStates(state, platformSync.state, emailSync.state);
      const results = [...platformSync.results, ...emailSync.results];
      await persist(newState);
      const totalNew = results.reduce((s, r) => s + r.newMessages, 0);
      const errors = results.filter((r) => r.errors.length > 0);
      const errorSummary = formatSyncErrorSummary(errors);
      const emailSummary = formatEmailSyncSummary(emailSync.results);
      setEmailSyncSummary(emailSummary);
      if (totalNew > 0) {
        notify(`同步完成：${totalNew} 条新消息`);
        if (canShowSystemNotification(systemNotificationsEnabled)) {
          new Notification("求职消息同步", {
            body: `发现 ${totalNew} 条新招聘消息`
          });
        }
      } else if (errors.length > 0) {
        notify(errorSummary || "同步部分失败，请确认已在浏览器中登录招聘平台");
      } else {
        notify("没有新消息");
      }
      setResumeToolStatus(
        totalNew > 0
          ? `同步完成：${totalNew} 条新消息${emailSummary ? `；${emailSummary}` : ""}${errorSummary ? `；部分来源失败：${errorSummary}` : ""}`
          : errors.length > 0
            ? `同步部分失败：${errorSummary || "请确认已登录招聘平台"}`
            : `同步完成，无新消息${emailSummary ? `；${emailSummary}` : ""}`
      );
    } catch (error) {
      notify("同步失败");
      setResumeToolStatus(
        `同步失败：${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      setSyncing(false);
    }
  }

  async function searchBossJobs() {
    const keyword = bossJobKeyword.trim();
    if (!keyword) {
      notify("请输入 BOSS 职位关键词");
      return;
    }
    setSyncing(true);
    setResumeToolStatus(`正在采集 BOSS 职位：${keyword}...`);
    try {
      const result = await syncBossJobSearch(state, { keyword, pages: 1, maxEvents: 60 });
      await persist(result.state);
      if (result.errors.length > 0) {
        notify("BOSS 职位采集未成功");
        setResumeToolStatus(`BOSS 职位采集失败：${result.errors.join("；")}`);
      } else {
        notify(result.newOpportunities > 0 ? `已新增 ${result.newOpportunities} 个岗位` : "职位采集完成，无新增岗位");
        setResumeToolStatus(`BOSS 职位采集完成：新增 ${result.newOpportunities} 个岗位`);
        setView("opportunities");
      }
    } finally {
      setSyncing(false);
    }
  }

  async function loginBossAccount() {
    setSyncing(true);
    setResumeToolStatus("正在打开 BOSS 登录窗口，请在弹出的 Edge 中登录你的账号...");
    try {
      const result = await openBossLoginWindow(300);
      setResumeToolStatus(result.message);
      notify(result.ok ? "请在弹出的 BOSS 窗口完成登录" : "BOSS 登录窗口打开失败");
    } finally {
      setSyncing(false);
    }
  }

  async function openBossDefaultBrowser() {
    const ok = await openPlatformInbox("boss");
    const result = {
      ok,
      message: ok ? "已在 BOSS 专用窗口打开消息页" : "打开 BOSS 专用窗口失败"
    };
    setResumeToolStatus(result.message);
    notify(result.ok ? "已打开 BOSS 专用窗口" : "打开 BOSS 专用窗口失败");
  }

  async function refreshBossMonitorDiagnostic() {
    setBossDiagnosticLoading(true);
    try {
      const response = await fetch("http://127.0.0.1:8787/crawler/boss/messages/status?maxEvents=50");
      const data = await response.json();
      const diagnostic = buildBossMonitorDiagnostic(data);
      setBossMonitorDiagnostic(diagnostic);
      const status = diagnostic.meta.monitorEnabled === false ? "未开启" : "已开启";
      const refreshing = diagnostic.meta.refreshing ? "，正在刷新" : "";
      setBossMonitorStatus(
        `BOSS 消息监听：${status}${refreshing}；缓存 ${diagnostic.eventCount} 条，带岗位链接 ${diagnostic.linkedEventCount} 条`
      );
      notify(diagnostic.linkedEventCount > 0
        ? `BOSS 诊断：发现 ${diagnostic.linkedEventCount} 条带岗位链接消息`
        : "BOSS 诊断：暂未发现带岗位链接消息");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setBossMonitorStatus(`BOSS 消息监听：诊断失败：${message}`);
      notify("BOSS 监听诊断失败");
    } finally {
      setBossDiagnosticLoading(false);
    }
  }

  async function startBossMessageMonitor() {
    setSyncing(true);
    setBossMonitorStatus("BOSS 消息监听：正在开启...");
    try {
      const response = await fetch("http://127.0.0.1:8787/crawler/boss/messages/start", { method: "POST" });
      const data = await response.json();
      const enabled = data.meta?.monitorEnabled !== false;
      setBossMonitorDiagnostic(buildBossMonitorDiagnostic(data));
      setBossMonitorStatus(enabled ? "BOSS 消息监听：已开启，正在低频刷新聊天列表" : "BOSS 消息监听：未开启");
      notify(enabled ? "已开启 BOSS 消息监听" : "BOSS 消息监听开启失败");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setBossMonitorStatus(`BOSS 消息监听：开启失败：${message}`);
      notify("BOSS 消息监听开启失败");
    } finally {
      setSyncing(false);
    }
  }

  async function stopBossMessageMonitor() {
    setSyncing(true);
    setBossMonitorStatus("BOSS 消息监听：正在暂停...");
    try {
      const response = await fetch("http://127.0.0.1:8787/crawler/boss/messages/stop", { method: "POST" });
      const data = await response.json();
      const enabled = data.meta?.monitorEnabled === true;
      setBossMonitorDiagnostic(buildBossMonitorDiagnostic(data));
      setBossMonitorStatus(enabled ? "BOSS 消息监听：仍在运行" : "BOSS 消息监听：已暂停");
      notify(enabled ? "BOSS 消息监听暂停失败" : "已暂停 BOSS 消息监听");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setBossMonitorStatus(`BOSS 消息监听：暂停失败：${message}`);
      notify("BOSS 消息监听暂停失败");
    } finally {
      setSyncing(false);
    }
  }

  async function addPlatformAccount(platform: Platform, accountName = "", localNote = "") {
    const normalizedAccount = accountName.trim();
    if (state.platformAccounts.some((a) => a.platform === platform && (a.accountName ?? "") === normalizedAccount)) {
      notify("该平台账号已登记");
      return;
    }
    const account: PlatformAccount = {
      id: `acc_${platform}_${Date.now().toString(36)}`,
      platform,
      displayName: normalizedAccount
        ? `${platformLabels[platform] ?? platform} · ${normalizedAccount}`
        : platformLabels[platform] ?? platform,
      accountName: normalizedAccount || undefined,
      localNote: localNote.trim() || undefined,
      authMode: "browser_session",
      lastSyncedAt: undefined
    };
    await persist({
      ...state,
      platformAccounts: [...state.platformAccounts, account]
    });
    notify(`已添加 ${account.displayName}`);
    // 尝试打开该平台收件箱
    openPlatformInbox(platform);
  }

  async function removePlatformAccount(accountId: string) {
    await persist({
      ...state,
      platformAccounts: state.platformAccounts.filter((a) => a.id !== accountId)
    });
    notify("已移除平台账号");
  }

  async function addEmailAccount(account: Omit<EmailAccount, "id" | "lastSyncedAt">) {
    if (state.emailAccounts.some((item) => item.emailAddress === account.emailAddress)) {
      notify("该邮箱已登记");
      return;
    }
    await persist({
      ...state,
      emailAccounts: [
        ...state.emailAccounts,
        { ...account, id: `email_${Date.now().toString(36)}` }
      ]
    });
    notify("邮箱账号已本地登记");
  }

  async function removeEmailAccount(accountId: string) {
    await persist({
      ...state,
      emailAccounts: state.emailAccounts.filter((account) => account.id !== accountId)
    });
    notify("已移除邮箱账号");
  }

  async function saveResumeProfile() {
    const now = new Date().toISOString();
    const existing = state.resumeProfiles[0];
    const profile: ResumeProfile = {
      id: existing?.id ?? "resume_default",
      title: existing?.title ?? "我的基础简历",
      baseFacts: parseFactsFromText(resumeFacts),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    };
    await persist({
      ...state,
      resumeProfiles: [profile, ...state.resumeProfiles.filter((item) => item.id !== profile.id)]
    });
    notify("基础简历事实已保存");
  }

  async function runResumeTailor() {
    const currentFacts = parseFactsFromText(resumeFacts);
    const savedProfile = state.resumeProfiles[0];
    const profile = currentFacts.length > 0 ? {
      id: savedProfile?.id ?? "resume_default",
      title: savedProfile?.title ?? "我的基础简历",
      baseFacts: currentFacts,
      createdAt: savedProfile?.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString()
    } : (savedProfile ?? {
      id: "resume_default",
      title: "我的基础简历",
      baseFacts: currentFacts,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    // 使用新流水线：方向分类 + 加权匹配 + 结构化简历 + 校验
    if (profile.baseFacts.length > 0 && jobDescription.trim()) {
      const tailored = await tailorResumeTool(
        profile,
        jobDescription,
        targetRole || "目标岗位",
        "目标公司",
        state.llmSettings,
        avatarDataUrl,
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        resumeExtraInstructions,
        useSystemResumeTemplate
      );
      setResumeHtml(tailored.htmlContent);
      setResumeDirection(`${tailored.directionLabel}（置信度 ${Math.round(tailored.confidence * 100)}%）`);
      setResumeTruthStatus(tailored.truthCheckSummary);
      setResumeToolStatus(tailored.message);

      // 同时保存为 ResumeVersion
      const content = tailored.structuredResume.summary + "\n\n" +
        tailored.scoredFacts.slice(0, 8).map((s) => `- ${s.fact.text}`).join("\n");
      const version: ResumeVersion = {
        id: `resume_ver_${Date.now().toString(36)}`,
        resumeId: profile.id,
        targetRole: targetRole || tailored.structuredResume.target,
        jdSummary: jobDescription.slice(0, 200),
        content,
        changeLog: [
          `岗位方向：${tailored.directionLabel}`,
          `匹配度最高：${tailored.scoredFacts[0]?.fact.tags.join("、") ?? "待匹配"}`,
          tailored.truthCheckSummary
        ],
        createdAt: new Date().toISOString()
      };
      setLastResumeVersion(version);

      const next = {
        ...state,
        resumeProfiles: [profile, ...state.resumeProfiles.filter((item) => item.id !== profile.id)],
        resumeVersions: [...state.resumeVersions, version]
      };
      await persist(next);
      notify(tailored.message);
      return;
    }

    // 兜底：LLM 增强生成
    const result = await tailorResumeWithAi({
      settings: state.llmSettings,
      profile,
      opportunity: {
        id: "manual_resume_target",
        company: "目标公司",
        role: targetRole,
        platform: "manual",
        status: "watching",
        priority: "normal",
        updatedAt: new Date().toISOString()
      },
      jobDescription
    });
    const next = {
      ...state,
      resumeProfiles: [profile, ...state.resumeProfiles.filter((item) => item.id !== profile.id)],
      resumeVersions: [...state.resumeVersions, result.version]
    };
    setLastResumeVersion(result.version);
    await persist(next);
    notify(result.message);
  }

  async function parseResumeUpload(file: File) {
    setResumeToolStatus(`parse_resume_file 正在解析 ${file.name}...`);
    try {
      const result = await parseResumeFileTool(file, state.llmSettings);
      if (!result.ok) {
        setResumeToolStatus(result.message);
        notify("未提取到可用简历文字");
        return;
      }
      setResumeFacts(result.text);
      setResumeToolStatus(`${result.message}，已写入基础简历事实。`);
      notify("简历文件解析完成");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setResumeToolStatus(`parse_resume_file 失败：${message}`);
      notify("简历文件解析失败");
    }
  }

  async function inferJdFromCurrentContext() {
    setResumeToolStatus("infer_jd_from_opportunities 正在识别消息和链接...");
    const result = await inferJdFromOpportunitiesTool(state, selectedConversationId);
    setResumeToolStatus(result.message);
    if (!result.ok) {
      notify("没有找到可识别的 JD");
      return;
    }
    setTargetRole(result.targetRole);
    setJobDescription(result.jobDescription);
    if (result.sourceUrl) setJdUrl(result.sourceUrl);
    notify("已自动识别 JD");
  }

  async function inferJdFromUrl() {
    setResumeToolStatus("正在读取 JD 链接...如果弹出浏览器窗口显示安全验证页，请在窗口中完成验证，系统会自动等待读取。");
    try {
      const result = await inferJdFromUrlTool(jdUrl);
      setResumeToolStatus(result.message);
      if (!result.ok) {
        notify("没有从链接识别到 JD");
        return;
      }
      setTargetRole(result.targetRole);
      setJobDescription(result.jobDescription);
      notify("已从链接识别 JD");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setResumeToolStatus(`链接读取失败：${message}`);
      notify("JD 链接读取失败，请确认浏览器中已完成验证后重试。");
  }
  }

  async function prepareResumeFromSelectedConversation() {
    if (!selectedConversation || !selectedOpportunity) {
      notify("请先选择一条收件箱会话");
      return;
    }

    const sourceUrl = selectResumeJdUrl(selectedMessages, selectedOpportunity);
    const seedText = buildResumeJdSeed(selectedOpportunity, selectedConversation, selectedMessages, sourceUrl);
    const inferredRole = pickBetterRole(selectedOpportunity.role, extractRoleFromText(seedText)) || selectedOpportunity.role;

    setTargetRole(inferredRole === "未识别岗位" ? "" : inferredRole);
    setJobDescription(seedText);
    setJdUrl(sourceUrl);
    setView("resume");
    setResumeToolStatus(sourceUrl
      ? "已从统一收件箱填入岗位消息和岗位链接，正在尝试读取链接 JD..."
      : "已从统一收件箱填入岗位消息；当前会话没有可用岗位详情链接。"
    );
    notify("已跳转到简历智能体并填入岗位信息");

    if (!sourceUrl) return;
    try {
      const result = await inferJdFromUrlTool(sourceUrl);
      if (result.ok) {
        setTargetRole(result.targetRole || inferredRole);
        setJobDescription(result.jobDescription || seedText);
        setResumeToolStatus(result.message);
        notify("已从岗位链接补全 JD");
      } else {
        setResumeToolStatus(`${result.message}；已保留收件箱消息作为 JD 草稿。`);
      }
    } catch (error) {
      setResumeToolStatus(`岗位链接读取失败，已保留收件箱消息作为 JD 草稿：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function pasteJdFromClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        notify("剪贴板为空");
        return;
      }
      const cleaned = text.trim();
      const hasJdSignals =
        /岗位职责|职位描述|任职要求|岗位要求|工作内容|职位要求/i.test(cleaned) ||
        cleaned.length > 300;

      if (hasJdSignals) {
        setJobDescription(cleaned);
        const roleMatch = cleaned.match(
          /(?:岗位|职位|Role)[:：\s]*([A-Za-z0-9+#/\u4e00-\u9fa5（）()·.\- ]{2,40})/i
        );
        if (roleMatch?.[1] && !targetRole.trim()) {
          setTargetRole(roleMatch[1].trim());
        }
        setResumeToolStatus(
          `已从剪贴板粘贴 JD 文本（${cleaned.length} 字），建议人工核对后点击"生成版本"。`
        );
        notify("已从剪贴板粘贴 JD");
      } else {
        setJobDescription(cleaned);
        setResumeToolStatus("已从剪贴板粘贴文本，但可能不是完整 JD，请人工核对。");
        notify("已从剪贴板粘贴");
      }
    } catch {
      notify("无法读取剪贴板，请手动粘贴到 JD 文本框");
    }
  }

  async function handleAvatarUpload(file: File) {
    if (!file.type.startsWith("image/")) {
      notify("请上传 jpg/png 图片");
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      notify("头像图片请小于 2MB");
      return;
    }
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
        reader.readAsDataURL(file);
      });
      setAvatarDataUrl(dataUrl);
      setResumeToolStatus(`头像已上传（${Math.round(file.size / 1024)}KB），生成简历时将包含头像。`);
      notify("头像已上传");
    } catch {
      notify("头像读取失败");
    }
  }

  async function markReminderDone(reminder: Reminder) {
    await persist({
      ...state,
      reminders: state.reminders.map((item) =>
        item.id === reminder.id ? { ...item, done: true } : item
      )
    });
  }

  async function toggleSystemNotifications() {
    if (systemNotificationsEnabled) {
      window.localStorage.setItem(NOTIFICATION_ENABLED_KEY, "false");
      setSystemNotificationsEnabled(false);
      notifiedReminderIds.current.clear();
      notify("本地系统通知已关闭");
      return;
    }

    if (!("Notification" in window)) {
      setNotificationPermission("unsupported");
      notify("当前浏览器不支持系统通知");
      return;
    }

    const result = Notification.permission === "granted"
      ? "granted"
      : await Notification.requestPermission();
    setNotificationPermission(result);
    if (result === "granted") {
      window.localStorage.setItem(NOTIFICATION_ENABLED_KEY, "true");
      setSystemNotificationsEnabled(true);
      notify("本地系统通知已开启");
    } else {
      window.localStorage.setItem(NOTIFICATION_ENABLED_KEY, "false");
      setSystemNotificationsEnabled(false);
      notify(result === "denied" ? "浏览器已拒绝通知权限" : "未开启通知权限");
    }
  }

  async function saveLlmSettings(settings: LlmSettings) {
    await persist({ ...state, llmSettings: settings });
    notify(settings.enabled ? "模型 API 配置已保存" : "已关闭模型 API");
  }

  function openPendingInbox() {
    const pendingConversation =
      state.conversations.find((conversation) => conversation.unreadCount > 0) ??
      state.conversations[0];
    if (pendingConversation) {
      setSelectedConversationId(pendingConversation.id);
      notify("已跳到待处理会话");
    } else {
      notify("暂无待处理消息");
    }
    setView("inbox");
  }

  function openUrgentOpportunities() {
    setHighlightUrgentOpportunities(true);
    setView("opportunities");
    notify(stats.urgent > 0 ? "已突出显示面试/测评/Offer 岗位" : "暂无面试/测评岗位");
  }

  function openAllOpportunities() {
    setHighlightUrgentOpportunities(false);
    setView("opportunities");
    notify("已打开岗位看板");
  }

  function notify(message: string) {
    setToast(message);
    window.setTimeout(() => setToast(""), 2200);
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">
            <BriefcaseBusiness size={22} />
          </div>
          <div>
            <strong>求职聚合智能体</strong>
            <span>本地优先 MVP</span>
          </div>
        </div>

        <nav className="nav-list" aria-label="主导航">
          <NavButton active={view === "inbox"} icon={<Inbox />} label="统一收件箱" onClick={() => setView("inbox")} />
          <NavButton active={view === "opportunities"} icon={<BriefcaseBusiness />} label="岗位看板" onClick={() => setView("opportunities")} />
          <NavButton active={view === "resume"} icon={<FileText />} label="简历智能体" onClick={() => setView("resume")} />
          <NavButton active={view === "settings"} icon={<Settings />} label="设置" onClick={() => setView("settings")} />
        </nav>

        <div className="sidebar-stats">
          <Metric label="待处理" value={stats.unread} onClick={openPendingInbox} />
          <Metric label="面试/测评" value={stats.urgent} onClick={openUrgentOpportunities} />
          <Metric label="岗位" value={state.opportunities.length} onClick={openAllOpportunities} />
        </div>
      </aside>

      <main className="workspace">
        <header className="topbar">
          <div>
            <h1>{viewTitle(view)}</h1>
          </div>
          <div className="topbar-actions">
            {view === "inbox" && (
              <button className="ghost-button" type="button" onClick={clearInboxMessages}>
                <Trash2 size={16} />
                一键清除所有消息
              </button>
            )}
            <button className="ghost-button" type="button" onClick={syncPlatforms} disabled={syncing}>
              <RefreshCw size={16} className={syncing ? "spin" : ""} />
              {syncing ? "同步中..." : "同步消息"}
            </button>
          </div>
        </header>

        {view === "inbox" && (
          <InboxView
            conversations={filteredConversations}
            opportunitiesById={opportunitiesById}
            messagesByConversation={messagesByConversation}
            selectedConversation={selectedConversation}
            selectedOpportunity={selectedOpportunity}
            selectedMessages={selectedMessages}
            selectedConversationId={selectedConversationId}
            timeRange={inboxTimeRange}
            selectedSourcePlatforms={inboxSourcePlatforms}
            sourceOptions={INBOX_SOURCE_PLATFORMS}
            sourceCounts={inboxSourceCounts}
            onTimeRangeChange={setInboxTimeRange}
            onSourcePlatformsChange={setInboxSourcePlatforms}
            onSelect={setSelectedConversationId}
            quickReplyKeywords={quickReplyKeywords}
            onQuickReplyKeywordsChange={setQuickReplyKeywords}
            quickReplyText={quickReplyText}
            onQuickReplyChange={setQuickReplyText}
            quickReplyTemplates={state.quickReplyTemplates}
            replyGenerating={replyGenerating}
            onGenerateQuickReply={generateQuickReply}
            onSaveQuickReplyTemplate={saveQuickReplyTemplate}
            onUseQuickReplyTemplate={setQuickReplyText}
            onRemoveQuickReplyTemplate={removeQuickReplyTemplate}
            onSendQuickReply={sendQuickReply}
            onDeleteMessage={deleteInboxMessage}
            onPrepareResume={prepareResumeFromSelectedConversation}
            onOpenSource={() => {
              void openConversationSource();
            }}
          />
        )}

        {view === "opportunities" && (
          <OpportunityBoard
            opportunities={state.opportunities}
            conversations={state.conversations}
            highlightUrgent={highlightUrgentOpportunities}
            bossJobKeyword={bossJobKeyword}
            bossMonitorStatus={bossMonitorStatus}
            syncing={syncing}
            boardReviewing={boardReviewing}
            onBossJobKeywordChange={setBossJobKeyword}
            onSearchBossJobs={searchBossJobs}
            onLoginBoss={loginBossAccount}
            onOpenBossDefaultBrowser={openBossDefaultBrowser}
            onStartBossMonitor={startBossMessageMonitor}
            onStopBossMonitor={stopBossMessageMonitor}
            bossMonitorDiagnostic={bossMonitorDiagnostic}
            bossDiagnosticLoading={bossDiagnosticLoading}
            onRefreshBossDiagnostic={refreshBossMonitorDiagnostic}
            onReviewBoardWithAi={reviewBoardWithAi}
            onSelectOpportunity={(opportunityId) => {
              const conv = state.conversations.find((c) => c.opportunityId === opportunityId);
              if (conv) {
                setSelectedConversationId(conv.id);
                setView("inbox");
              }
            }}
          />
        )}

        {view === "resume" && (
          <ResumeAgent
            resumeFacts={resumeFacts}
            onResumeFactsChange={setResumeFacts}
            targetRole={targetRole}
            onTargetRoleChange={setTargetRole}
            jobDescription={jobDescription}
            onJobDescriptionChange={setJobDescription}
            extraInstructions={resumeExtraInstructions}
            onExtraInstructionsChange={setResumeExtraInstructions}
            useSystemTemplate={useSystemResumeTemplate}
            onUseSystemTemplateChange={setUseSystemResumeTemplate}
            jdUrl={jdUrl}
            onJdUrlChange={setJdUrl}
            latestVersion={lastResumeVersion ?? state.resumeVersions.at(-1) ?? null}
            toolStatus={resumeToolStatus}
            resumeHtml={resumeHtml}
            resumeDirection={resumeDirection}
            resumeTruthStatus={resumeTruthStatus}
            avatarDataUrl={avatarDataUrl}
            onParseResumeUpload={parseResumeUpload}
            onInferJd={inferJdFromCurrentContext}
            onInferJdUrl={inferJdFromUrl}
            onPasteJd={pasteJdFromClipboard}
            onSaveProfile={saveResumeProfile}
            onRunTailor={runResumeTailor}
            onAvatarUpload={handleAvatarUpload}
          />
        )}

        {view === "settings" && (
          <SettingsView
            reminders={state.reminders}
            llmSettings={state.llmSettings}
            platformAccounts={state.platformAccounts}
            emailAccounts={state.emailAccounts}
            emailSyncSummary={emailSyncSummary}
            onDoneReminder={markReminderDone}
            systemNotificationsEnabled={systemNotificationsEnabled}
            notificationPermission={notificationPermission}
            onToggleNotifications={toggleSystemNotifications}
            onSaveLlmSettings={saveLlmSettings}
            onAddPlatform={addPlatformAccount}
            onRemovePlatform={removePlatformAccount}
            onAddEmailAccount={addEmailAccount}
            onRemoveEmailAccount={removeEmailAccount}
          />
        )}
      </main>

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

function NavButton({
  active,
  icon,
  label,
  onClick
}: {
  active: boolean;
  icon: JSX.Element;
  label: string;
  onClick: () => void;
}) {
  return (
    <button className={active ? "nav-button active" : "nav-button"} type="button" onClick={onClick}>
      {icon}
      <span>{label}</span>
    </button>
  );
}

function Metric({ label, value, onClick }: { label: string; value: number; onClick?: () => void }) {
  const content = (
    <>
      <span>{label}</span>
      <strong>{value}</strong>
    </>
  );

  if (onClick) {
    return (
      <button className="metric metric-button" type="button" onClick={onClick}>
        {content}
      </button>
    );
  }

  return <div className="metric">{content}</div>;
}

function opportunityTitle(opportunity?: Opportunity, messages: Message[] = []): string {
  const text = messages.map((message) => message.body).join("\n");
  const inferredCompany = text ? extractCompanyFromText(text) : "";
  const inferredRole = text ? extractRoleFromText(text) : "";
  const company = cleanTitlePart(pickBetterCompany(opportunity?.company, inferredCompany), "未识别公司");
  const role = cleanOptionalTitlePart(pickBetterRole(opportunity?.role, inferredRole));
  const suffix = role ? titleStatusSuffix(opportunity, text) : "";
  return [company, role, suffix].filter(Boolean).join(" · ");
}

function buildBossMonitorDiagnostic(raw: unknown): BossMonitorDiagnostic {
  const data = isRecord(raw) ? raw : {};
  const events = Array.isArray(data.events) ? data.events.filter(isRecord) : [];
  const metaRaw = isRecord(data.meta) ? data.meta : {};
  const meta: BossMonitorDiagnostic["meta"] = {
    monitorEnabled: typeof metaRaw.monitorEnabled === "boolean" ? metaRaw.monitorEnabled : undefined,
    refreshing: typeof metaRaw.refreshing === "boolean" ? metaRaw.refreshing : undefined,
    refreshedAt: typeof metaRaw.refreshedAt === "string" ? metaRaw.refreshedAt : undefined,
    refreshStartedAt: typeof metaRaw.refreshStartedAt === "string" ? metaRaw.refreshStartedAt : undefined,
    refreshError: typeof metaRaw.refreshError === "string" ? metaRaw.refreshError : undefined,
    lastReason: typeof metaRaw.lastReason === "string" ? metaRaw.lastReason : undefined,
    debugPort: typeof metaRaw.debugPort === "number" ? metaRaw.debugPort : undefined,
    pollMs: typeof metaRaw.pollMs === "number" ? metaRaw.pollMs : undefined,
    cdpConnected: typeof metaRaw.cdpConnected === "boolean" ? metaRaw.cdpConnected : undefined,
    strategy: typeof metaRaw.strategy === "string" ? metaRaw.strategy : undefined
  };
  const linkedEvents = events
    .map((event) => {
      const sourceUrl = typeof event.sourceUrl === "string" ? event.sourceUrl : "";
      const body = typeof event.messageBody === "string" ? event.messageBody : "";
      const jobUrl = [sourceUrl, ...extractHttpUrls(body)].find(isBossJobDetailUrl) ?? "";
      if (!jobUrl) return null;
      return {
        company: typeof event.company === "string" ? event.company : "",
        role: typeof event.role === "string" ? event.role : "",
        contactName: typeof event.contactName === "string" ? event.contactName : "",
        capturedAt: typeof event.capturedAt === "string" ? event.capturedAt : "",
        jobUrl
      };
    })
    .filter((event): event is BossMonitorDiagnostic["linkedEvents"][number] => Boolean(event));
  return {
    ok: Boolean(data.ok),
    eventCount: events.length,
    linkedEventCount: linkedEvents.length,
    errors: Array.isArray(data.errors) ? data.errors.map(String) : [],
    meta,
    linkedEvents
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function formatDiagnosticTime(value?: unknown): string {
  if (!value || typeof value !== "string") return "未知";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", { hour12: false });
}

function selectConversationSource(
  messages: Message[],
  opportunity?: Opportunity
): { url?: string; isEmail: boolean; message?: Message } {
  const newestFirst = [...messages].reverse();
  const hasBossMessage = newestFirst.some((message) => {
    const text = `${message.sourceUrl ?? ""}\n${message.body}`;
    return /zhipin\.com|BOSS直聘|岗位链接：https?:\/\/(?:[^/\s"'<>）)】]+\.)?zhipin\.com\/job_detail\//i.test(text);
  });
  if (hasBossMessage) {
    const bossMessageJobUrl = newestFirst
      .map((message) => [
        ...extractHttpUrls(message.body),
        message.sourceUrl
      ].filter((url): url is string => Boolean(url?.trim())).find(isBossJobDetailUrl))
      .find((url): url is string => Boolean(url));
    if (bossMessageJobUrl) return { url: bossMessageJobUrl, isEmail: false };

    if (isBossJobDetailUrl(opportunity?.sourceUrl)) {
      return { url: opportunity?.sourceUrl, isEmail: false };
    }
  }

  const candidateUrls = [
    ...newestFirst.flatMap((message) => [
      message.sourceUrl,
      ...extractHttpUrls(message.body)
    ]),
    opportunity?.sourceUrl
  ].filter((url): url is string => Boolean(url?.trim()));
  const bossJobDetailUrl = candidateUrls.find(isBossJobDetailUrl);
  if (bossJobDetailUrl) return { url: bossJobDetailUrl, isEmail: false };

  const latestSourceMessage = newestFirst.find((message) => message.sourceUrl || message.source === "email");
  const fallbackUrl = latestSourceMessage?.source === "email"
    ? latestSourceMessage.sourceUrl
    : latestSourceMessage?.sourceUrl ?? opportunity?.sourceUrl;
  return {
    url: fallbackUrl,
    isEmail: latestSourceMessage?.source === "email",
    message: latestSourceMessage
  };
}

function hideDuplicateBossMessages(
  messages: Message[],
  conversationsById: Map<string, Conversation>
): Message[] {
  const grouped = new Map<string, Message>();
  const passthrough: Message[] = [];

  for (const message of messages) {
    const conversation = conversationsById.get(message.conversationId);
    if (conversation?.platform !== "boss") {
      passthrough.push(message);
      continue;
    }
    const key = duplicateBossMessageKey(message);
    if (!key) {
      passthrough.push(message);
      continue;
    }
    const previous = grouped.get(key);
    grouped.set(key, previous ? pickBossMessageWithBetterSource(previous, message) : message);
  }

  const visibleMessages = [...passthrough, ...grouped.values()].sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  return visibleMessages.length === messages.length ? messages : visibleMessages;
}

function duplicateBossMessageKey(message: Message): string {
  const company = extractLineValue(message.body, "公司");
  const role = extractLineValue(message.body, "岗位");
  const contact = extractLineValue(message.body, "联系人") || message.sender;
  const latest = extractLineValue(message.body, "最近消息");
  if (!company || !role || !latest) return "";
  return [
    message.conversationId,
    canonicalDuplicatePart(company),
    canonicalDuplicatePart(role),
    canonicalDuplicatePart(contact),
    canonicalDuplicatePart(latest)
  ].join("|");
}

function extractLineValue(body: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = body.match(new RegExp(`^\\s*${escaped}[:：]\\s*(.+?)\\s*$`, "im"));
  return match?.[1]?.trim() ?? "";
}

function canonicalDuplicatePart(value: string): string {
  return value.replace(/[，。；、,.!?！？~\s"'“”‘’·|｜:：-]/g, "").toLowerCase().slice(0, 160);
}

function pickBossMessageWithBetterSource(left: Message, right: Message): Message {
  const leftScore = bossSourceScore(left);
  const rightScore = bossSourceScore(right);
  if (leftScore !== rightScore) return rightScore > leftScore ? right : left;
  if (left.body.length !== right.body.length) return right.body.length > left.body.length ? right : left;
  return right.sentAt >= left.sentAt ? right : left;
}

function bossSourceScore(message: Message): number {
  let score = 0;
  if (isBossJobDetailUrl(message.sourceUrl)) score += 8;
  if (isBossJobDetailUrl(message.body)) score += 6;
  if (message.sourceUrl && !/\/web\/geek\/chat$/i.test(message.sourceUrl)) score += 1;
  return score;
}

function selectResumeJdUrl(messages: Message[], opportunity?: Opportunity): string {
  const newestFirst = [...messages].reverse();
  const candidateUrls = [
    ...newestFirst.flatMap((message) => [
      message.sourceUrl,
      ...extractHttpUrls(message.body)
    ]),
    opportunity?.sourceUrl
  ].filter((url): url is string => Boolean(url?.trim()));
  return candidateUrls.find(isBossJobDetailUrl) ?? candidateUrls.find(isLikelyJdSourceUrl) ?? "";
}

function extractHttpUrls(text: string): string[] {
  return Array.from(text.matchAll(/https?:\/\/[^\s"'<>）)】]+/gi), (match) =>
    match[0].replace(/[，。；、,.!?！？]+$/g, "")
  );
}

function isLikelyJdSourceUrl(value?: string): boolean {
  if (!value || !/^https?:\/\//i.test(value)) return false;
  if (isBossJobDetailUrl(value)) return true;
  try {
    const url = new URL(value);
    const text = `${url.hostname}${url.pathname}`.toLowerCase();
    if (/\/web\/geek\/chat|\/messages?|mail\.google|outlook\.|qq\.com|163\.com|126\.com/.test(text)) return false;
    return /job|position|career|campus|recruit|greenhouse|lever|workday|mokahr|beisen|italent|zhaopin|51job|nowcoder/.test(text);
  } catch {
    return false;
  }
}

function buildResumeJdSeed(
  opportunity: Opportunity,
  conversation: Conversation,
  messages: Message[],
  sourceUrl: string
): string {
  const relevantMessages = messages
    .filter((message) => message.direction !== "outbound")
    .slice(-8)
    .map((message) => `${message.sender}: ${message.body}`)
    .join("\n\n");
  return [
    `公司：${opportunity.company}`,
    `岗位：${opportunity.role}`,
    `联系人：${conversation.contactName}`,
    sourceUrl ? `岗位详情链接：${sourceUrl}` : "",
    "",
    "招聘/JD相关消息：",
    relevantMessages || messages.slice(-8).map((message) => `${message.sender}: ${message.body}`).join("\n\n")
  ].filter((line, index, lines) => line || lines[index - 1] !== "").join("\n").trim();
}

function existingConversationAnalysisText(
  opportunity: Opportunity,
  conversation: Conversation,
  messages: Message[]
): string {
  return [
    `公司：${opportunity.company}`,
    `岗位：${opportunity.role}`,
    `联系人：${conversation.contactName}`,
    ...messages.map((message) => `${message.sender}: ${message.body}`)
  ].join("\n").slice(0, 5000);
}

function extractEmailSubject(message?: Message): string {
  if (!message?.body) return "";
  return message.body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";
}

function removeConversationFromState(state: AppState, conversationId: string): AppState {
  const conversation = state.conversations.find((item) => item.id === conversationId);
  const removedMessageIds = new Set(
    state.messages.filter((message) => message.conversationId === conversationId).map((message) => message.id)
  );
  const remainingConversations = state.conversations.filter((item) => item.id !== conversationId);
  const shouldRemoveOpportunity = conversation
    ? !remainingConversations.some((item) => item.opportunityId === conversation.opportunityId)
    : false;

  return {
    ...state,
    conversations: remainingConversations,
    messages: state.messages.filter((message) => message.conversationId !== conversationId),
    opportunities: shouldRemoveOpportunity
      ? state.opportunities.filter((item) => item.id !== conversation?.opportunityId)
      : state.opportunities,
    reminders: state.reminders.filter((reminder) =>
      reminder.sourceId !== conversationId &&
      !removedMessageIds.has(reminder.sourceId) &&
      (!shouldRemoveOpportunity || reminder.sourceId !== conversation?.opportunityId)
    )
  };
}

function replaceReviewedBatch(state: AppState, batch: NormalizedBatch): AppState {
  const opportunityIds = new Set(batch.opportunities.map((item) => item.id));
  const conversationIds = new Set(batch.conversations.map((item) => item.id));
  const messageIds = new Set(batch.messages.map((item) => item.id));
  const replacementReminderSourceIds = new Set([
    ...batch.reminders.map((item) => item.sourceId),
    ...conversationIds,
    ...messageIds,
    ...opportunityIds
  ]);

  return {
    ...state,
    opportunities: [
      ...state.opportunities.filter((item) => !opportunityIds.has(item.id)),
      ...batch.opportunities
    ],
    conversations: [
      ...state.conversations.filter((item) => !conversationIds.has(item.id)),
      ...batch.conversations
    ],
    messages: [
      ...state.messages.filter((item) => !messageIds.has(item.id)),
      ...batch.messages
    ].sort((left, right) => left.sentAt.localeCompare(right.sentAt)),
    reminders: [
      ...state.reminders.filter((item) => !replacementReminderSourceIds.has(item.sourceId)),
      ...batch.reminders
    ]
  };
}

function filterMessagesByTimeRange(messages: Message[], range: InboxTimeRange): Message[] {
  if (range === "all") return messages;
  const start = startDateForInboxRange(range);
  if (!start) return messages;
  const startTime = start.getTime();
  return messages.filter((message) => new Date(message.sentAt).getTime() >= startTime);
}

function matchesInboxSourceFilter(
  conversation: Conversation,
  message: Message,
  selectedPlatforms: Platform[]
): boolean {
  if (selectedPlatforms.length === 0) return false;
  if (selectedPlatforms.includes(conversation.platform)) return true;
  if (message.source === "email" && selectedPlatforms.includes("email")) return true;
  if (message.source === "manual" && selectedPlatforms.includes("manual")) return true;
  return false;
}

function countInboxSourceMessages(
  messages: Message[],
  conversationsById: Map<string, Conversation>,
  timeRange: InboxTimeRange,
  options: Platform[]
): Record<string, number> {
  const counts = Object.fromEntries(options.map((platform) => [platform, 0])) as Record<string, number>;
  const scopedMessages = filterMessagesByTimeRange(messages, timeRange);

  for (const message of scopedMessages) {
    const conversation = conversationsById.get(message.conversationId);
    if (!conversation) continue;
    for (const option of options) {
      if (option === "email") {
        if (conversation.platform === "email" || message.source === "email") {
          counts.email = (counts.email ?? 0) + 1;
        }
        continue;
      }
      if (option === "manual") {
        if (conversation.platform === "manual" || message.source === "manual") {
          counts.manual = (counts.manual ?? 0) + 1;
        }
        continue;
      }
      if (conversation.platform === option) {
        counts[option] = (counts[option] ?? 0) + 1;
      }
    }
  }

  return counts;
}

function startDateForInboxRange(range: InboxTimeRange): Date | null {
  const date = new Date();
  if (range === "today") {
    date.setHours(0, 0, 0, 0);
    return date;
  }
  const days: Record<Exclude<InboxTimeRange, "all" | "today">, number> = {
    "7d": 7,
    "30d": 30,
    "90d": 90
  };
  const offset = days[range as Exclude<InboxTimeRange, "all" | "today">];
  if (!offset) return null;
  date.setDate(date.getDate() - offset);
  return date;
}

function pickBetterCompany(current: string | undefined, inferred: string): string | undefined {
  const currentValue = current?.trim() ?? "";
  if (inferred && (isBadTitlePart(currentValue) || looksLikeBadCompany(currentValue) || inferred.length < currentValue.length || looksLikeSentence(currentValue))) return inferred;
  return currentValue || inferred;
}

function pickBetterRole(current: string | undefined, inferred: string): string | undefined {
  const currentValue = current?.trim() ?? "";
  if (inferred && (isBadTitlePart(currentValue) || /职位$/.test(currentValue) || looksLikeSentence(currentValue))) return inferred;
  if (inferred && !looksLikeRole(currentValue) && looksLikeRole(inferred)) return inferred;
  if (looksLikeSentence(currentValue) || isBadTitlePart(currentValue)) return inferred || "";
  return currentValue || inferred;
}

function isBadTitlePart(value: string): boolean {
  return !value || value === "未识别公司" || value === "未识别岗位" || value.endsWith("消息");
}

function looksLikeSentence(value: string): boolean {
  return value.length > 24 || /[，。；,;]|成为|推出|覆盖|关注|感谢|收到|我们|使命/.test(value);
}

function looksLikeBadCompany(value: string): boolean {
  return /^(并)?投递|岗位|职位|以下是|试卷名称|考试链接/.test(value);
}

function looksLikeRole(value: string): boolean {
  return /实习生|工程师|经理|专员|总监|主管|助理|顾问|分析师|设计师|运营|开发|测试|产品|前端|后端|算法|客户端|数据|架构|运维|安全|软件方向/.test(value);
}

function titleStatusSuffix(opportunity: Opportunity | undefined, text: string): string {
  if (opportunity?.status !== "assessment") return "";
  if (/笔试|试卷|考试|在线测试/i.test(text)) return "笔试";
  return "测评";
}

function cleanTitlePart(value: string | undefined, fallback: string): string {
  const cleaned = value?.replace(/\s+/g, " ").trim();
  return cleaned && cleaned.length > 0 ? cleaned : fallback;
}

function cleanOptionalTitlePart(value: string | undefined): string {
  const cleaned = value?.replace(/\s+/g, " ").trim() ?? "";
  if (!cleaned || cleaned === "未识别岗位" || looksLikeSentence(cleaned)) return "";
  return cleaned;
}

function formatMessageTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  if (sameDay) return `今天 ${time}`;
  if (date.toDateString() === yesterday.toDateString()) return `昨天 ${time}`;
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function InboxTimeRangeSelect({
  value,
  onChange
}: {
  value: InboxTimeRange;
  onChange: (value: InboxTimeRange) => void;
}) {
  return (
    <select
      className="range-select"
      value={value}
      onChange={(event) => onChange(event.target.value as InboxTimeRange)}
      aria-label="选择统一收件箱已同步消息时间范围"
    >
      <option value="all">已同步 · 全部时间</option>
      <option value="today">已同步 · 今天</option>
      <option value="7d">已同步 · 近 7 天</option>
      <option value="30d">已同步 · 近 30 天</option>
      <option value="90d">已同步 · 近 90 天</option>
    </select>
  );
}

function InboxSourceFilter({
  selectedPlatforms,
  options,
  counts,
  onChange
}: {
  selectedPlatforms: Platform[];
  options: Platform[];
  counts: Record<string, number>;
  onChange: (value: Platform[]) => void;
}) {
  const allSelected = selectedPlatforms.length === options.length;
  const selected = new Set(selectedPlatforms);
  function toggleAll() {
    onChange(allSelected ? [] : [...options]);
  }
  function togglePlatform(platform: Platform) {
    onChange(
      selected.has(platform)
        ? selectedPlatforms.filter((item) => item !== platform)
        : [...selectedPlatforms, platform]
    );
  }

  return (
    <div className="source-filter" aria-label="选择统一收件箱消息来源">
      <label>
        <input type="checkbox" checked={allSelected} onChange={toggleAll} />
        全选
      </label>
      {options.map((item) => (
        <label key={item}>
          <input
            type="checkbox"
            checked={selected.has(item)}
            onChange={() => togglePlatform(item)}
          />
          {platformLabels[item] ?? item}
          <span className="source-count">{counts[item] ?? 0}</span>
        </label>
      ))}
    </div>
  );
}

function InboxView({
  conversations,
  opportunitiesById,
  messagesByConversation,
  selectedConversation,
  selectedOpportunity,
  selectedMessages,
  selectedConversationId,
  timeRange,
  selectedSourcePlatforms,
  sourceOptions,
  sourceCounts,
  onTimeRangeChange,
  onSourcePlatformsChange,
  onSelect,
  quickReplyKeywords,
  onQuickReplyKeywordsChange,
  quickReplyText,
  onQuickReplyChange,
  quickReplyTemplates,
  replyGenerating,
  onGenerateQuickReply,
  onSaveQuickReplyTemplate,
  onUseQuickReplyTemplate,
  onRemoveQuickReplyTemplate,
  onSendQuickReply,
  onDeleteMessage,
  onPrepareResume,
  onOpenSource
}: {
  conversations: Conversation[];
  opportunitiesById: Map<string, Opportunity>;
  messagesByConversation: Map<string, AppState["messages"]>;
  selectedConversation?: Conversation;
  selectedOpportunity?: Opportunity;
  selectedMessages: AppState["messages"];
  selectedConversationId: string;
  timeRange: InboxTimeRange;
  selectedSourcePlatforms: Platform[];
  sourceOptions: Platform[];
  sourceCounts: Record<string, number>;
  onTimeRangeChange: (value: InboxTimeRange) => void;
  onSourcePlatformsChange: (value: Platform[]) => void;
  onSelect: (id: string) => void;
  quickReplyKeywords: string;
  onQuickReplyKeywordsChange: (value: string) => void;
  quickReplyText: string;
  onQuickReplyChange: (value: string) => void;
  quickReplyTemplates: QuickReplyTemplate[];
  replyGenerating: boolean;
  onGenerateQuickReply: () => void;
  onSaveQuickReplyTemplate: () => void;
  onUseQuickReplyTemplate: (body: string) => void;
  onRemoveQuickReplyTemplate: (templateId: string) => void;
  onSendQuickReply: () => void;
  onDeleteMessage: (messageId: string) => void;
  onPrepareResume: () => void;
  onOpenSource: () => void;
}) {
  const latestMessageWithAnySource = [...selectedMessages].reverse().find((message) => message.sourceUrl || message.source === "email");
  const hasSourceLink = Boolean(
    latestMessageWithAnySource?.sourceUrl ||
    (latestMessageWithAnySource?.source !== "email" && selectedOpportunity?.sourceUrl)
  );

  if (conversations.length === 0) {
    return (
      <section className="empty-state">
        <Inbox size={34} />
        <h2>还没有聚合消息</h2>
        <p>当前已同步时间范围内暂无会话。可切换范围，或先在设置中绑定招聘平台/邮箱账号后同步。</p>
        <div className="conversation-list-toolbar">
          <InboxTimeRangeSelect value={timeRange} onChange={onTimeRangeChange} />
          <InboxSourceFilter
            selectedPlatforms={selectedSourcePlatforms}
            options={sourceOptions}
            counts={sourceCounts}
            onChange={onSourcePlatformsChange}
          />
        </div>
      </section>
    );
  }

  return (
    <div className="inbox-layout">
      <section className="conversation-list" aria-label="会话列表">
        <div className="conversation-list-toolbar">
          <span>已同步消息范围</span>
          <InboxTimeRangeSelect value={timeRange} onChange={onTimeRangeChange} />
          <InboxSourceFilter
            selectedPlatforms={selectedSourcePlatforms}
            options={sourceOptions}
            counts={sourceCounts}
            onChange={onSourcePlatformsChange}
          />
        </div>
        {conversations
          .slice()
          .sort((left, right) => right.lastMessageAt.localeCompare(left.lastMessageAt))
          .map((conversation) => {
            const opportunity = opportunitiesById.get(conversation.opportunityId);
            const messages = messagesByConversation.get(conversation.id) ?? [];
            const latest = messages.at(-1);
            const title = opportunityTitle(opportunity, messages);
            return (
              <button
                key={conversation.id}
                className={
                  conversation.id === selectedConversationId
                    ? "conversation-card active"
                    : "conversation-card"
                }
                type="button"
                onClick={() => onSelect(conversation.id)}
              >
                <div className="conversation-card-top">
                  <strong>{title}</strong>
                  <span>{platformLabels[conversation.platform] ?? conversation.platform}</span>
                </div>
                <p>{conversation.contactName || "招聘方"}</p>
                <small>
                  {latest ? `${formatMessageTime(latest.sentAt)} · ${latest.body.slice(0, 58)}` : "暂无消息"}
                </small>
              </button>
            );
          })}
      </section>

      <section className="message-panel">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">统一收件箱</p>
            <h2>{opportunityTitle(selectedOpportunity, selectedMessages)}</h2>
          </div>
          <div className="panel-actions">
            {selectedOpportunity && (
              <button className="ghost-button" type="button" onClick={onPrepareResume}>
                <FileText size={16} />
                生成简历
              </button>
            )}
            {hasSourceLink && (
              <button className="ghost-button" type="button" onClick={() => onOpenSource()}>
                <ExternalLink size={16} />
                打开来源
              </button>
            )}
            {selectedOpportunity && (
              <span className={`status-pill ${selectedOpportunity.status}`}>
                {statusLabels[selectedOpportunity.status]}
              </span>
            )}
          </div>
        </div>

        <div className="assistant-panel">
          <div className="quick-ai-row">
            <input
              value={quickReplyKeywords}
              onChange={(event) => onQuickReplyKeywordsChange(event.target.value)}
              placeholder="输入关键词让 AI 生成回复，例如：确认面试、询问时间、已完成测评..."
            />
            <button
              className="ghost-button"
              type="button"
              onClick={onGenerateQuickReply}
              disabled={replyGenerating || !quickReplyKeywords.trim()}
            >
              <Sparkles size={16} className={replyGenerating ? "spin" : ""} />
              {replyGenerating ? "生成中" : "AI 生成"}
            </button>
          </div>

          {quickReplyTemplates.length > 0 && (
            <div className="quick-template-list">
              {quickReplyTemplates.map((template) => (
                <div key={template.id} className="quick-template-item">
                  <button className="template-chip" type="button" onClick={() => onUseQuickReplyTemplate(template.body)}>
                    {template.title}
                  </button>
                  <button className="icon-button" type="button" title="删除常用回复" onClick={() => onRemoveQuickReplyTemplate(template.id)}>
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="quick-reply-row">
            <input
              value={quickReplyText}
              onChange={(event) => onQuickReplyChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  onSendQuickReply();
                }
              }}
              placeholder="输入快捷回复，按 Enter 发送..."
            />
            <button
              className="ghost-button"
              type="button"
              onClick={onSaveQuickReplyTemplate}
              disabled={!quickReplyText.trim()}
            >
              <Save size={16} />
              存常用
            </button>
            <button
              className="primary-button"
              type="button"
              onClick={onSendQuickReply}
              disabled={!quickReplyText.trim()}
            >
              <Send size={16} />
              发送
            </button>
          </div>
        </div>

        <div className="message-thread">
          {selectedMessages.map((message) => (
            <article key={message.id} className={`message-bubble ${message.direction}`}>
              <div>
                <strong>{message.sender}</strong>
                <span>{intentLabel(message.intent)}</span>
                <time dateTime={message.sentAt}>{formatMessageTime(message.sentAt)}</time>
                <button
                  className="message-delete-button"
                  type="button"
                  title="删除这条消息"
                  onClick={() => onDeleteMessage(message.id)}
                >
                  删除
                </button>
              </div>
              <p>{message.body}</p>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}

function OpportunityBoard({
  opportunities,
  conversations,
  highlightUrgent,
  bossJobKeyword,
  bossMonitorStatus,
  syncing,
  boardReviewing,
  onBossJobKeywordChange,
  onSearchBossJobs,
  onLoginBoss,
  onOpenBossDefaultBrowser,
  onStartBossMonitor,
  onStopBossMonitor,
  bossMonitorDiagnostic,
  bossDiagnosticLoading,
  onRefreshBossDiagnostic,
  onReviewBoardWithAi,
  onSelectOpportunity
}: {
  opportunities: Opportunity[];
  conversations: Conversation[];
  highlightUrgent: boolean;
  bossJobKeyword: string;
  bossMonitorStatus: string;
  bossMonitorDiagnostic: BossMonitorDiagnostic | null;
  bossDiagnosticLoading: boolean;
  syncing: boolean;
  boardReviewing: boolean;
  onBossJobKeywordChange: (value: string) => void;
  onSearchBossJobs: () => void;
  onLoginBoss: () => void;
  onOpenBossDefaultBrowser: () => void;
  onStartBossMonitor: () => void;
  onStopBossMonitor: () => void;
  onRefreshBossDiagnostic: () => void;
  onReviewBoardWithAi: () => void;
  onSelectOpportunity: (opportunityId: string) => void;
}) {
  const columns: Opportunity["status"][] = [
    "applied",
    "in_conversation",
    "interview",
    "assessment",
    "offer",
    "rejected"
  ];
  return (
    <div className="agent-layout">
      <section className="tool-panel">
        <div className="panel-heading compact">
          <div>
            <p className="eyebrow">BOSS 职位搜索采集</p>
            <h2>把搜索结果加入岗位看板</h2>
          </div>
        </div>
        <div className="inline-input-action">
          <input
            value={bossJobKeyword}
            onChange={(event) => onBossJobKeywordChange(event.target.value)}
            placeholder="例如：大模型开发实习生、前端实习生、Java 开发"
          />
          <button className="primary-button" type="button" onClick={onSearchBossJobs} disabled>
            <RefreshCw size={16} />
            已暂停
          </button>
        </div>
        <div className="topbar-actions">
          <button className="ghost-button" type="button" onClick={onLoginBoss} disabled={syncing}>
            <ExternalLink size={16} />
            登录 BOSS 账号（爬虫窗口）
          </button>
          <button className="ghost-button" type="button" onClick={onOpenBossDefaultBrowser} disabled={syncing}>
            <ExternalLink size={16} />
            BOSS 专用窗口打开消息
          </button>
          <button className="ghost-button" type="button" onClick={onStartBossMonitor} disabled={syncing}>
            <RefreshCw size={16} />
            开启消息监听
          </button>
          <button className="ghost-button" type="button" onClick={onStopBossMonitor} disabled={syncing}>
            暂停监听
          </button>
          <button className="ghost-button" type="button" onClick={onRefreshBossDiagnostic} disabled={syncing || bossDiagnosticLoading}>
            <RefreshCw size={16} className={bossDiagnosticLoading ? "spin" : ""} />
            刷新诊断
          </button>
          <button className="ghost-button" type="button" onClick={onReviewBoardWithAi} disabled={syncing || boardReviewing}>
            <Sparkles size={16} />
            {boardReviewing ? "AI复核中" : "AI复核看板"}
          </button>
        </div>
        <p className="settings-note">{bossMonitorStatus}</p>
        <BossMonitorDiagnosticPanel diagnostic={bossMonitorDiagnostic} />
        <p className="settings-note">已按 BOSS 直聘 robots.txt 暂停职位搜索/JD 扫描采集；后台只低频同步用户登录后可见的聊天消息，不自动投递、不发送消息。</p>
      </section>

      <div className="board">
        {columns.map((status) => (
          <section key={status} className="board-column">
            <div className="column-title">
              <strong>{statusLabels[status]}</strong>
              <span>{opportunities.filter((item) => item.status === status).length}</span>
            </div>
            {opportunities
              .filter((item) => item.status === status)
              .map((opportunity) => (
                <article
                  key={opportunity.id}
                  className={
                    highlightUrgent && ["interview", "assessment", "offer"].includes(opportunity.status)
                      ? "opportunity-card urgent-highlight clickable"
                      : "opportunity-card clickable"
                  }
                  onClick={() => onSelectOpportunity(opportunity.id)}
                  title="点击查看对应消息"
                >
                  <strong>{opportunity.company}</strong>
                  <p>{opportunity.role}</p>
                  <span>{platformLabels[opportunity.platform] ?? opportunity.platform}</span>
                </article>
              ))}
          </section>
        ))}
      </div>
    </div>
  );
}

function ResumeAgent({
  resumeFacts,
  onResumeFactsChange,
  targetRole,
  onTargetRoleChange,
  jobDescription,
  onJobDescriptionChange,
  extraInstructions,
  onExtraInstructionsChange,
  useSystemTemplate,
  onUseSystemTemplateChange,
  jdUrl,
  onJdUrlChange,
  latestVersion,
  toolStatus,
  resumeHtml,
  resumeDirection,
  resumeTruthStatus,
  avatarDataUrl,
  onParseResumeUpload,
  onInferJd,
  onInferJdUrl,
  onPasteJd,
  onSaveProfile,
  onRunTailor,
  onAvatarUpload
}: {
  resumeFacts: string;
  onResumeFactsChange: (value: string) => void;
  targetRole: string;
  onTargetRoleChange: (value: string) => void;
  jobDescription: string;
  onJobDescriptionChange: (value: string) => void;
  extraInstructions: string;
  onExtraInstructionsChange: (value: string) => void;
  useSystemTemplate: boolean;
  onUseSystemTemplateChange: (value: boolean) => void;
  jdUrl: string;
  onJdUrlChange: (value: string) => void;
  latestVersion: ResumeVersion | null;
  toolStatus: string;
  resumeHtml: string;
  resumeDirection: string;
  resumeTruthStatus: string;
  avatarDataUrl: string;
  onParseResumeUpload: (file: File) => void;
  onInferJd: () => void;
  onInferJdUrl: () => void;
  onPasteJd: () => void;
  onSaveProfile: () => void;
  onRunTailor: () => void;
  onAvatarUpload: (file: File) => void;
}) {
  return (
    <div className="resume-grid">
      <section className="tool-panel">
        <div className="panel-heading compact">
          <h2>基础简历事实</h2>
          <div className="panel-actions">
            {avatarDataUrl ? (
              <img
                src={avatarDataUrl}
                alt="头像预览"
                style={{ width: 32, height: 32, borderRadius: "50%", objectFit: "cover", border: "1px solid #d0d7de" }}
              />
            ) : null}
            <label className="file-button">
              <Upload size={16} />
              上传头像
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) onAvatarUpload(file);
                  event.currentTarget.value = "";
                }}
              />
            </label>
            <label className="file-button">
              <Upload size={16} />
              解析简历文件
              <input
                type="file"
                accept=".txt,.md,.docx,.pdf,image/png,image/jpeg,image/webp,image/bmp"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) onParseResumeUpload(file);
                  event.currentTarget.value = "";
                }}
              />
            </label>
            <button className="ghost-button" type="button" onClick={onSaveProfile}>
              <Save size={16} />
              保存事实
            </button>
          </div>
        </div>
        {toolStatus && <p className="tool-status">{toolStatus}</p>}
        <textarea
          className="resume-facts-textarea"
          value={resumeFacts}
          onChange={(event) => onResumeFactsChange(event.target.value)}
          placeholder="上传 txt/docx/pdf/图片简历解析，或一行一个真实经历/技能/项目事实。系统只会基于这里的内容改写。"
        />
      </section>

      <section className="tool-panel">
        <div className="panel-heading compact">
          <h2>岗位需求</h2>
          <div className="panel-actions">
            <button className="ghost-button" type="button" onClick={onInferJd}>
              <Sparkles size={16} />
              自动识别 JD
            </button>
            <button className="primary-button" type="button" onClick={onRunTailor}>
              <Sparkles size={16} />
              生成版本
            </button>
          </div>
        </div>
        <label>
          目标岗位
          <input value={targetRole} onChange={(event) => onTargetRoleChange(event.target.value)} />
        </label>
        <label>
          JD 链接
          <div className="inline-input-action">
            <input
              value={jdUrl}
              onChange={(event) => onJdUrlChange(event.target.value)}
              placeholder="https://... 岗位详情页"
            />
            <button className="ghost-button" type="button" onClick={onInferJdUrl}>
              <Sparkles size={16} />
              识别链接
            </button>
          </div>
        </label>
        <p className="jd-hint">建议：在浏览器中打开岗位页，复制 JD 正文后回到这里点击下方按钮粘贴。</p>
        <div className="panel-actions" style={{ marginBottom: 8 }}>
          <button className="ghost-button" type="button" onClick={onPasteJd}>
            <Clipboard size={16} />
            从剪贴板粘贴 JD
          </button>
        </div>
        <textarea
          value={jobDescription}
          onChange={(event) => onJobDescriptionChange(event.target.value)}
          placeholder="粘贴 JD，或点击自动识别 JD / 识别链接填入岗位职责、任职要求、加分项。"
        />
        <label>
          给智能体的额外要求
          <textarea
            value={extraInstructions}
            onChange={(event) => onExtraInstructionsChange(event.target.value)}
            placeholder="例如：更偏后端开发表达；弱化前端内容；突出 C++/Python 基础和项目实践；语气更像校招简历；不要写太夸张。这里会传给模型 API。"
            style={{ minHeight: 96 }}
          />
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={useSystemTemplate}
            onChange={(event) => onUseSystemTemplateChange(event.target.checked)}
          />
          使用系统模板排版
          <span className="jd-hint">关闭后将直接让模型 API 生成完整 HTML 简历，用于测试模型自身能力。</span>
        </label>
      </section>

      <section className="tool-panel resume-output">
        <h2>定制版本</h2>
        {resumeDirection && <p className="tool-status">方向：{resumeDirection}</p>}
        {resumeTruthStatus && (
          <p className={`tool-status ${resumeTruthStatus.includes("通过") ? "" : "risk-line"}`}>
            校验：{resumeTruthStatus}
          </p>
        )}
        {resumeHtml ? (
          <>
            <div className="resume-preview-wrap">
              <iframe
                className="resume-preview-iframe"
                srcDoc={resumeHtml}
                title="简历预览"
                sandbox="allow-same-origin"
              />
            </div>
            <div className="panel-actions">
              <button
                className="primary-button"
                type="button"
                onClick={() => {
                  const blob = new Blob([resumeHtml], { type: "text/html;charset=utf-8" });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = "简历_投递版.html";
                  a.click();
                  URL.revokeObjectURL(url);
                }}
              >
                <Download size={16} />
                下载 HTML
              </button>
            </div>
          </>
        ) : latestVersion ? (
          <pre>{latestVersion.content}</pre>
        ) : (
          <p>生成后会显示可复制的 HTML 简历版本。</p>
        )}
      </section>
    </div>
  );
}

function SettingsView({
  reminders,
  llmSettings,
  platformAccounts,
  emailAccounts,
  emailSyncSummary,
  onDoneReminder,
  systemNotificationsEnabled,
  notificationPermission,
  onToggleNotifications,
  onSaveLlmSettings,
  onAddPlatform,
  onRemovePlatform,
  onAddEmailAccount,
  onRemoveEmailAccount
}: {
  reminders: Reminder[];
  llmSettings: LlmSettings;
  platformAccounts: PlatformAccount[];
  emailAccounts: EmailAccount[];
  emailSyncSummary: string;
  onDoneReminder: (reminder: Reminder) => void;
  systemNotificationsEnabled: boolean;
  notificationPermission: NotificationPermissionState;
  onToggleNotifications: () => void;
  onSaveLlmSettings: (settings: LlmSettings) => void;
  onAddPlatform: (platform: Platform, accountName?: string, localNote?: string) => void;
  onRemovePlatform: (accountId: string) => void;
  onAddEmailAccount: (account: Omit<EmailAccount, "id" | "lastSyncedAt">) => void;
  onRemoveEmailAccount: (accountId: string) => void;
}) {
  const [draftSettings, setDraftSettings] = useState<LlmSettings>(llmSettings);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [modelLookupStatus, setModelLookupStatus] = useState("");
  const [isLookingUpModels, setIsLookingUpModels] = useState(false);
  const [platformDraft, setPlatformDraft] = useState<{ platform: Platform; accountName: string; localNote: string }>({
    platform: "boss",
    accountName: "",
    localNote: ""
  });
  const [emailDraft, setEmailDraft] = useState<Omit<EmailAccount, "id" | "lastSyncedAt">>({
    displayName: "",
    emailAddress: "",
    imapHost: "imap.qq.com",
    imapPort: 993,
    secure: true,
    username: "",
    password: ""
  });

  useEffect(() => {
    setDraftSettings(llmSettings);
    setAvailableModels([]);
    setModelLookupStatus("");
  }, [llmSettings]);

  async function detectModels() {
    setIsLookingUpModels(true);
    setModelLookupStatus("正在检测可用模型...");
    try {
      const models = await listAvailableModels(draftSettings);
      setAvailableModels(models);
      if (models.length === 0) {
        setModelLookupStatus("接口可访问，但没有返回模型列表，请手动填写模型名。");
        return;
      }
      setDraftSettings((current) => ({
        ...current,
        model: models.includes(current.model) ? current.model : models[0]
      }));
      setModelLookupStatus(`已识别 ${models.length} 个可用模型。`);
    } catch (error) {
      setAvailableModels([]);
      setModelLookupStatus(`模型检测失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setIsLookingUpModels(false);
    }
  }

  return (
    <div className="settings-grid">
      <section className="tool-panel">
        <div className="panel-heading compact">
          <h2>模型 API</h2>
          <button className="primary-button" type="button" onClick={() => onSaveLlmSettings(draftSettings)}>
            <Save size={16} />
            保存配置
          </button>
        </div>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={draftSettings.enabled}
            onChange={(event) =>
              setDraftSettings({ ...draftSettings, enabled: event.target.checked })
            }
          />
          启用模型增强回复和简历生成
        </label>
        <label>
          服务名称
          <input
            value={draftSettings.providerName}
            onChange={(event) =>
              setDraftSettings({ ...draftSettings, providerName: event.target.value })
            }
            placeholder="OpenAI / DeepSeek / My Gateway"
          />
        </label>
        <label>
          Base URL
          <input
            value={draftSettings.baseUrl}
            onChange={(event) =>
              setDraftSettings({ ...draftSettings, baseUrl: event.target.value })
            }
            placeholder="https://api.openai.com/v1 或 https://api.deepseek.com"
          />
        </label>
        <label>
          API Key
          <input
            type="password"
            value={draftSettings.apiKey}
            onChange={(event) =>
              setDraftSettings({ ...draftSettings, apiKey: event.target.value })
            }
            placeholder="sk-..."
          />
        </label>
        <div className="model-detect-row">
          <button
            className="ghost-button"
            type="button"
            onClick={detectModels}
            disabled={isLookingUpModels}
          >
            <Sparkles size={16} />
            {isLookingUpModels ? "检测中" : "检测可用模型"}
          </button>
          {modelLookupStatus && <span>{modelLookupStatus}</span>}
        </div>
        <div className="platform-bind-grid">
          <label>
            Model
            {availableModels.length > 0 ? (
              <select
                value={draftSettings.model}
                onChange={(event) =>
                  setDraftSettings({ ...draftSettings, model: event.target.value })
                }
              >
                {availableModels.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </select>
            ) : (
              <input
                value={draftSettings.model}
                onChange={(event) =>
                  setDraftSettings({ ...draftSettings, model: event.target.value })
                }
                placeholder="gpt-4o-mini / deepseek-chat"
              />
            )}
          </label>
          <label>
            Temperature
            <input
              type="number"
              min="0"
              max="1"
              step="0.1"
              value={draftSettings.temperature}
              onChange={(event) =>
                setDraftSettings({
                  ...draftSettings,
                  temperature: Number(event.target.value)
                })
              }
            />
          </label>
        </div>
        <p className="settings-note">
          浏览器版会把 key 存在本机 localStorage，适合个人自用测试；正式使用建议切到 Tauri
          桌面壳或自建后端代理。
        </p>
      </section>

      <section className="tool-panel">
        <div className="panel-heading compact">
          <h2>本地提醒</h2>
          <button className={systemNotificationsEnabled ? "ghost-button" : "primary-button"} type="button" onClick={onToggleNotifications}>
            {systemNotificationsEnabled ? <BellOff size={16} /> : <Bell size={16} />}
            {systemNotificationsEnabled ? "关闭通知" : "开启通知"}
          </button>
        </div>
        <p className="settings-note">
          系统通知：{notificationStatusText(systemNotificationsEnabled, notificationPermission)}
        </p>
        <div className="reminder-list">
          {reminders.length === 0 && <p>暂无待办提醒。</p>}
          {reminders.map((reminder) => (
            <article key={reminder.id} className={reminder.done ? "reminder done" : "reminder"}>
              <div>
                <strong>{reminder.title}</strong>
                <span>{new Date(reminder.dueAt).toLocaleString()}</span>
              </div>
              {!reminder.done && (
                <button className="icon-button" type="button" onClick={() => onDoneReminder(reminder)}>
                  <CheckCircle2 size={18} />
                </button>
              )}
            </article>
          ))}
        </div>
      </section>
      <section className="tool-panel">
        <div className="panel-heading compact">
          <h2>招聘平台账号绑定</h2>
        </div>
        <p className="settings-note">
          账号信息只保存在本机本程序，不上传云端；不要在这里填写密码。绑定后会复用本机浏览器登录会话主动打开并读取对应平台消息页，即使当前没打开该网站，也会尝试自动同步到统一收件箱。
        </p>
        <div className="settings-inline">
          <label>
            平台
            <select
              value={platformDraft.platform}
              onChange={(event) => setPlatformDraft({ ...platformDraft, platform: event.target.value as Platform })}
            >
              {(["boss", "nowcoder", "zhaopin", "51job"] as Platform[]).map((platform) => (
                <option key={platform} value={platform}>{platformLabels[platform] ?? platform}</option>
              ))}
            </select>
          </label>
          <label>
            账号标识/手机号备注
            <input
              value={platformDraft.accountName}
              onChange={(event) => setPlatformDraft({ ...platformDraft, accountName: event.target.value })}
              placeholder="仅本地保存，如 188****1874 / 主账号"
            />
          </label>
        </div>
        <label>
          本地备注
          <input
            value={platformDraft.localNote}
            onChange={(event) => setPlatformDraft({ ...platformDraft, localNote: event.target.value })}
            placeholder="例如：校招账号 / 需要先登录后再同步"
          />
        </label>
        <div className="panel-actions">
          <button
            className="primary-button"
            type="button"
            onClick={() => {
              onAddPlatform(platformDraft.platform, platformDraft.accountName, platformDraft.localNote);
              setPlatformDraft({ ...platformDraft, accountName: "", localNote: "" });
            }}
          >
            绑定账号到本机
          </button>
        </div>
        {platformAccounts.length === 0 && (
          <p className="settings-note">BOSS 直聘会使用内置的本地低频爬虫同步；牛客、智联、前程无忧等其它平台需要先登记账号，并在首次打开的平台页面完成登录。</p>
        )}
        {platformAccounts.map((account) => (
          <div key={account.id} className="reminder" style={{ opacity: 1 }}>
            <div>
              <strong>{account.displayName || platformLabels[account.platform] || account.platform}</strong>
              <span>状态：已登记到本机 · 自动同步已开启 · 不上传云端</span>
              {account.localNote && <span>备注：{account.localNote}</span>}
              <span>
                {account.lastSyncedAt
                  ? `上次同步：${new Date(account.lastSyncedAt).toLocaleString()}`
                  : "尚未同步"}
              </span>
            </div>
            <button className="ghost-button" type="button" onClick={() => onRemovePlatform(account.id)}>
              移除
            </button>
          </div>
        ))}
      </section>
      <section className="tool-panel">
        <div className="panel-heading compact">
          <h2>邮箱 HR 邮件同步</h2>
        </div>
        <p className="settings-note">
          邮箱配置只保存在本机本程序；请优先填写邮箱授权码，不要填写网页登录密码。系统会通过本地 IMAP 读取招聘/HR相关邮件并汇入统一收件箱。
        </p>
        {emailSyncSummary && (
          <p className="settings-note email-sync-diagnostic">
            最近一次邮箱同步：{emailSyncSummary}
          </p>
        )}
        <div className="platform-bind-grid">
          <label>
            邮箱地址
            <input
              value={emailDraft.emailAddress}
              onChange={(event) => setEmailDraft({ ...emailDraft, emailAddress: event.target.value, username: event.target.value })}
              placeholder="name@example.com"
            />
          </label>
          <label>
            显示名称
            <input
              value={emailDraft.displayName}
              onChange={(event) => setEmailDraft({ ...emailDraft, displayName: event.target.value })}
              placeholder="求职邮箱 / QQ邮箱"
            />
          </label>
        </div>
        <div className="settings-inline">
          <label>
            IMAP Host
            <input value={emailDraft.imapHost} onChange={(event) => setEmailDraft({ ...emailDraft, imapHost: event.target.value })} />
          </label>
          <label>
            Port
            <input type="number" value={emailDraft.imapPort} onChange={(event) => setEmailDraft({ ...emailDraft, imapPort: Number(event.target.value) })} />
          </label>
        </div>
        <label>
          用户名
          <input value={emailDraft.username} onChange={(event) => setEmailDraft({ ...emailDraft, username: event.target.value })} placeholder="通常是完整邮箱地址" />
        </label>
        <label>
          授权码/应用专用密码
          <input type="password" value={emailDraft.password} onChange={(event) => setEmailDraft({ ...emailDraft, password: event.target.value })} placeholder="仅本机保存，用于 IMAP 登录" />
        </label>
        <label className="checkbox-row">
          <input type="checkbox" checked={emailDraft.secure} onChange={(event) => setEmailDraft({ ...emailDraft, secure: event.target.checked })} />
          使用 SSL/TLS
        </label>
        <div className="panel-actions">
          <button
            className="primary-button"
            type="button"
            onClick={() => {
              onAddEmailAccount({
                ...emailDraft,
                displayName: emailDraft.displayName || emailDraft.emailAddress
              });
              setEmailDraft({ ...emailDraft, displayName: "", emailAddress: "", username: "", password: "" });
            }}
          >
            绑定邮箱到本机
          </button>
        </div>
        {emailAccounts.map((account) => (
          <div key={account.id} className="reminder" style={{ opacity: 1 }}>
            <div>
              <strong>{account.displayName || account.emailAddress}</strong>
              <span>{account.emailAddress} · {account.imapHost}:{account.imapPort}</span>
              <span>{account.lastSyncedAt ? `上次同步：${new Date(account.lastSyncedAt).toLocaleString()}` : "尚未同步"}</span>
            </div>
            <button className="ghost-button" type="button" onClick={() => onRemoveEmailAccount(account.id)}>移除</button>
          </div>
        ))}
      </section>
      <section className="tool-panel">
        <h2>合规边界</h2>
        <ul className="policy-list">
          <li>浏览器助手只读取当前登录页面中可见的会话内容。</li>
          <li>回复内容由你手动输入，系统不会自动生成或发送回复。</li>
          <li>简历改写只基于你保存的真实事实，不补写缺失经历。</li>
          <li>应用不保存招聘平台账号密码。</li>
        </ul>
      </section>
    </div>
  );
}

function BossMonitorDiagnosticPanel({ diagnostic }: { diagnostic: BossMonitorDiagnostic | null }) {
  if (!diagnostic) {
    return (
      <div className="diagnostic-panel">
        <p className="settings-note">尚未读取 BOSS 监听诊断。点击“刷新诊断”查看缓存、错误和岗位链接事件。</p>
      </div>
    );
  }

  const meta = diagnostic.meta;
  const statusItems = [
    ["监听", meta.monitorEnabled === false ? "关闭" : "开启"],
    ["刷新", meta.refreshing ? "进行中" : "空闲"],
    ["缓存消息", String(diagnostic.eventCount)],
    ["岗位链接", String(diagnostic.linkedEventCount)],
    ["轮询", meta.pollMs ? `${Math.round(Number(meta.pollMs) / 1000)}s` : "未知"],
    ["最近刷新", formatDiagnosticTime(meta.refreshedAt)]
  ];

  return (
    <div className="diagnostic-panel">
      <div className="diagnostic-grid">
        {statusItems.map(([label, value]) => (
          <div className="diagnostic-item" key={label}>
            <span>{label}</span>
            <strong>{value}</strong>
          </div>
        ))}
      </div>
      {meta.refreshStartedAt && (
        <p className="settings-note">刷新开始：{formatDiagnosticTime(meta.refreshStartedAt)}；原因：{String(meta.lastReason ?? "未知")}</p>
      )}
      {(meta.refreshError || diagnostic.errors.length > 0) && (
        <p className="settings-note error-text">
          最近错误：{String(meta.refreshError || diagnostic.errors.join("；"))}
        </p>
      )}
      {diagnostic.linkedEvents.length > 0 ? (
        <div className="diagnostic-links">
          <strong>最近带岗位链接的 BOSS 消息</strong>
          {diagnostic.linkedEvents.slice(0, 5).map((event, index) => (
            <a href={event.jobUrl} target="_blank" rel="noreferrer" key={`${event.jobUrl}_${index}`}>
              {event.company || "未识别公司"} · {event.role || "未识别岗位"} · {event.contactName || "招聘方"}
            </a>
          ))}
        </div>
      ) : (
        <p className="settings-note">当前缓存里还没有带岗位详情链接的 BOSS 事件。</p>
      )}
    </div>
  );
}

function mergeSyncedStates(base: AppState, platformState: AppState, emailState: AppState): AppState {
  return {
    ...base,
    platformAccounts: mergeById(base.platformAccounts, platformState.platformAccounts),
    emailAccounts: mergeById(base.emailAccounts, emailState.emailAccounts),
    opportunities: mergeById(base.opportunities, platformState.opportunities, emailState.opportunities),
    conversations: mergeById(base.conversations, platformState.conversations, emailState.conversations),
    messages: mergeById(base.messages, platformState.messages, emailState.messages),
    reminders: mergeById(base.reminders, platformState.reminders, emailState.reminders),
    draftReplies: mergeById(base.draftReplies, platformState.draftReplies, emailState.draftReplies)
  };
}

function mergeById<T extends { id: string }>(...groups: T[][]): T[] {
  const map = new Map<string, T>();
  for (const group of groups) {
    for (const item of group) {
      map.set(item.id, item);
    }
  }
  return Array.from(map.values());
}

function canShowSystemNotification(enabled: boolean): boolean {
  return enabled && "Notification" in window && Notification.permission === "granted";
}

function formatSyncErrorSummary(results: Array<{ platform?: string; errors: string[] }>): string {
  return results
    .flatMap((result) =>
      result.errors.map((error) => {
        const label = result.platform ? (platformLabels[result.platform] ?? result.platform) : "同步";
        return `${label}：${error}`;
      })
    )
    .join("；")
    .slice(0, 260);
}

function formatEmailSyncSummary(results: EmailSyncResult[]): string {
  if (results.length === 0) return "";
  const scanned = results.reduce((sum, result) => sum + result.scannedMessages, 0);
  const candidates = results.reduce((sum, result) => sum + result.candidateMessages, 0);
  const returned = results.reduce((sum, result) => sum + result.returnedEmails, 0);
  const existing = results.reduce((sum, result) => sum + result.existingMessages, 0);
  const filtered = results.reduce((sum, result) => sum + result.filteredMessages, 0);
  const added = results.reduce((sum, result) => sum + result.newMessages, 0);
  const errors = results
    .flatMap((result) => result.errors.map((error) => `${result.accountName}：${simplifyEmailSyncError(error)}`))
    .slice(0, 2);
  const successfulConnections = results
    .flatMap((result) => result.diagnostics?.connectionAttempts ?? [])
    .filter((attempt) => attempt.ok)
    .map((attempt) => formatEmailConnectionMode(attempt));
  const folders = Array.from(new Set(results.flatMap((result) => result.folders.map(formatMailboxName))))
    .filter(Boolean)
    .slice(0, 5);
  const folderErrorCount = results.reduce(
    (sum, result) => sum + (result.diagnostics?.folders ?? []).filter((folder) => (folder.errors?.length ?? 0) > 0).length,
    0
  );
  const parts = [
    `邮箱扫描 ${scanned} 封`,
    `招聘候选 ${candidates} 封`,
    `代理返回 ${returned} 封`,
    `新增 ${added} 封`
  ];
  if (existing > 0) parts.push(`已存在 ${existing} 封`);
  if (filtered > 0) parts.push(`前端过滤 ${filtered} 封`);
  if (folderErrorCount > 0) parts.push(`${folderErrorCount} 个文件夹读取失败`);
  if (successfulConnections.length > 0) parts.push(`连接 ${Array.from(new Set(successfulConnections)).slice(0, 2).join(" / ")}`);
  if (folders.length > 0) parts.push(`文件夹 ${folders.join(" / ")}`);
  if (errors.length > 0) parts.push(`错误 ${errors.join("；")}`);
  return parts.join("，").slice(0, 320);
}

function simplifyEmailSyncError(error: string): string {
  return error
    .replace(/^邮箱 IMAP 连接失败：/, "")
    .replace(/Failed to receive greeting from server in required time\. Maybe should use TLS\??/i, "连接超时，端口可能需要 SSL/TLS")
    .replace(/Invalid login|Authentication failed|AUTHENTICATIONFAILED|LOGIN failed/gi, "登录失败，请检查授权码")
    .slice(0, 160);
}

function formatEmailConnectionMode(attempt: { host?: string; port?: number; secure?: boolean; doSTARTTLS?: boolean }): string {
  const mode = attempt.secure ? "SSL/TLS" : attempt.doSTARTTLS ? "STARTTLS" : "非TLS";
  return `${attempt.host ?? "IMAP"}:${attempt.port ?? ""} ${mode}`;
}

function formatMailboxName(path: string): string {
  return path
    .replace(/^\[Gmail\][/.]/i, "")
    .replace(/^INBOX$/i, "INBOX")
    .slice(0, 32);
}

function notificationStatusText(enabled: boolean, permission: NotificationPermissionState): string {
  if (permission === "unsupported") return "当前浏览器不支持";
  if (!enabled) return permission === "granted" ? "已关闭" : "未开启";
  if (permission === "granted") return "已开启";
  if (permission === "denied") return "浏览器已拒绝";
  return "等待授权";
}

function getStats(state: AppState) {
  const unread = state.conversations.reduce((sum, item) => sum + item.unreadCount, 0);
  const urgent = state.opportunities.filter((item) =>
    ["interview", "assessment", "offer"].includes(item.status)
  ).length;
  return { unread, urgent };
}

function viewTitle(view: View): string {
  const titles: Record<View, string> = {
    inbox: "统一收件箱",
    opportunities: "岗位看板",
    resume: "简历智能体",
    settings: "设置与提醒"
  };
  return titles[view];
}
