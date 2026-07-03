import { isoNow, stableId } from "./ids.ts";
import { classifyIntent, statusFromIntent } from "./intent.ts";
import type {
  Conversation,
  Message,
  NormalizedBatch,
  Opportunity,
  RawConnectorPayload,
  Reminder
} from "./types";

function cleanText(value: string | undefined, fallback: string): string {
  const cleaned = value?.replace(/\s+/g, " ").trim();
  return cleaned && cleaned.length > 0 ? cleaned : fallback;
}

function dueSoon(receivedAt: string, hours: number): string {
  const date = new Date(receivedAt);
  date.setHours(date.getHours() + hours);
  return date.toISOString();
}

export function normalizeConnectorPayload(payload: RawConnectorPayload): NormalizedBatch {
  const now = payload.capturedAt ?? isoNow();
  const latestBody = payload.messages.at(-1)?.body ?? "";
  const intent = classifyIntent(latestBody);
  const company = cleanText(payload.company, "未识别公司");
  const role = cleanText(payload.role, "未识别岗位");
  const identity = aggregateIdentity(company, role, payload.platform, payload.url);
  const opportunityId = stableId("opp", identity);
  const conversationId = stableId("conv", [opportunityId]);

  const opportunity: Opportunity = {
    id: opportunityId,
    company,
    role,
    platform: payload.platform,
    status: statusFromIntent(intent),
    sourceUrl: payload.url,
    priority: intent === "interview_invite" || intent === "assessment" || intent === "offer" ? "high" : "normal",
    updatedAt: now
  };

  const messages: Message[] = payload.messages.map((message, index) => {
    const body = message.body.trim();
    const sentAt = message.sentAt ?? now;
    return {
      id:
        message.id ??
        stableId("msg", [conversationId, sentAt, body.slice(0, 96), String(index)]),
      conversationId,
      direction: message.direction ?? "inbound",
      sender: cleanText(message.sender, payload.contactName ?? "招聘方"),
      body,
      sentAt,
      intent: classifyIntent(body),
      source: payload.source,
      sourceUrl: message.sourceUrl ?? payload.url
    };
  });

  const unreadCount = messages.filter((message) => message.direction === "inbound").length;
  const conversation: Conversation = {
    id: conversationId,
    opportunityId,
    platform: payload.platform,
    contactName: cleanText(payload.contactName, "招聘方"),
    unreadCount,
    lastMessageAt: messages.at(-1)?.sentAt ?? now
  };

  const reminders: Reminder[] =
    intent === "general" || intent === "rejection"
      ? []
      : [
          {
            id: stableId("rem", [conversationId, intent, now]),
            sourceType: "message",
            sourceId: messages.at(-1)?.id ?? conversationId,
            title: `${company} ${role}: ${reminderTitle(intent)}`,
            dueAt: dueSoon(now, intent === "interview_invite" ? 4 : 12),
            priority: opportunity.priority,
            done: false
          }
        ];

  return {
    opportunities: [opportunity],
    conversations: [conversation],
    messages,
    reminders
  };
}

function aggregateIdentity(company: string, role: string, platform: string, url?: string): string[] {
  const companyKey = canonicalTitlePart(company);
  const roleKey = canonicalTitlePart(role);
  const hasCompany = companyKey && companyKey !== "未识别公司";
  const hasRole = roleKey && roleKey !== "未识别岗位";

  // 同一公司 + 岗位，无论来自 BOSS、邮箱、ATS、官网，都聚合到同一个机会。
  if (hasCompany && hasRole) return [companyKey, roleKey];
  // 只有公司时也按公司聚合，避免同一企业的投递成功/笔试/结果通知散落。
  if (hasCompany) return [companyKey, "company-only"];
  // 无法识别时保留来源隔离，避免所有未知消息合并到一起。
  return [platform, companyKey || company, roleKey || role, url ?? ""];
}

function canonicalTitlePart(value: string): string {
  return value
    .replace(/\s+/g, "")
    .replace(/[，。,.；;:：|｜/\\]+/g, "")
    .replace(/(?:校园招聘组|校招项目组|招聘组|HR|hr)$/g, "")
    .trim();
}

export function mergeBatch<T extends { id: string }>(current: T[], incoming: T[]): T[] {
  const merged = new Map<string, T>();
  for (const item of current) merged.set(item.id, item);
  for (const item of incoming) merged.set(item.id, { ...merged.get(item.id), ...item });
  return Array.from(merged.values());
}

function reminderTitle(intent: string): string {
  switch (intent) {
    case "interview_invite":
      return "确认面试时间";
    case "assessment":
      return "完成测评/笔试";
    case "material_request":
      return "补充材料";
    case "offer":
      return "处理 Offer 沟通";
    default:
      return "回复招聘消息";
  }
}
